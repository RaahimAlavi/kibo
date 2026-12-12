use crate::services;
use serde_json::{json, Value};
use std::time::Duration;

const COMPOSIO_BASE_V3: &str = "https://backend.composio.dev/api/v3";
const COMPOSIO_BASE_V3_1: &str = "https://backend.composio.dev/api/v3.1";
const DEFAULT_USER_ID: &str = "kibo_desktop_user";

fn resolve_api_key(custom_key: Option<String>) -> String {
    if let Some(k) = custom_key {
        let trimmed = k.trim().to_string();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    let stored = services::read_settings();
    stored
        .get("kibo_composio_key")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let head: String = chars.iter().take(4).collect();
    let tail: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{}...{}", head, tail)
}

fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())
}

#[derive(Debug, Clone)]
struct ConnectedAcct {
    id: String,
    slug: String,
    status: String,
    user_id: String,
    created_at: String,
}

async fn fetch_connected_accounts_raw(
    client: &reqwest::Client,
    api_key: &str,
) -> Result<Vec<ConnectedAcct>, String> {
    let url = format!("{}/connected_accounts?limit=100", COMPOSIO_BASE_V3);
    let resp = client
        .get(&url)
        .header("x-api-key", api_key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Network error contacting Composio: {}", e))?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let parsed_msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("message")
                    .or_else(|| v.get("error").and_then(|e| e.get("message")))
                    .or_else(|| v.get("detail"))
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        return Err(format!("Composio API error ({}): {}", status.as_u16(), parsed_msg));
    }

    let body: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Invalid JSON from Composio: {}", e))?;
    let items = body
        .get("items")
        .and_then(|v| v.as_array())
        .or_else(|| body.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::new();
    for item in items {
        let id = item
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();
        if id.is_empty() {
            continue;
        }
        let slug = item
            .get("toolkit")
            .and_then(|t| t.get("slug"))
            .and_then(|v| v.as_str())
            .or_else(|| item.get("appName").and_then(|v| v.as_str()))
            .or_else(|| item.get("appUniqueId").and_then(|v| v.as_str()))
            .unwrap_or_default()
            .to_lowercase();
        let acct_status = item
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("UNKNOWN")
            .to_uppercase();
        let user_id = item
            .get("user_id")
            .or_else(|| item.get("entityId"))
            .and_then(|v| v.as_str())
            .unwrap_or(DEFAULT_USER_ID)
            .to_string();
        let created_at = item
            .get("created_at")
            .or_else(|| item.get("createdAt"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        out.push(ConnectedAcct {
            id,
            slug,
            status: acct_status,
            user_id,
            created_at,
        });
    }

    // Prioritize ACTIVE accounts first
    out.sort_by_key(|a| if a.status == "ACTIVE" { 0 } else { 1 });
    Ok(out)
}

pub async fn get_status(custom_key: Option<String>) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({
            "success": false,
            "connected": false,
            "accountsCount": 0,
            "accounts": [],
            "error": "No Composio API key configured."
        });
    }

    let client = match build_client() {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "success": false,
                "connected": false,
                "accountsCount": 0,
                "accounts": [],
                "error": e
            });
        }
    };

    match fetch_connected_accounts_raw(&client, &api_key).await {
        Ok(accounts) => {
            let active_count = accounts.iter().filter(|a| a.status == "ACTIVE").count();
            let acct_json: Vec<Value> = accounts
                .iter()
                .map(|a| {
                    json!({
                        "id": a.id,
                        "slug": a.slug,
                        "status": a.status,
                        "userId": a.user_id,
                        "createdAt": a.created_at,
                    })
                })
                .collect();
            json!({
                "success": true,
                "connected": true,
                "maskedKey": mask_key(&api_key),
                "accountsCount": active_count,
                "accounts": acct_json,
            })
        }
        Err(err) => json!({
            "success": false,
            "connected": false,
            "maskedKey": mask_key(&api_key),
            "accountsCount": 0,
            "accounts": [],
            "error": err,
        }),
    }
}

pub async fn get_connected_accounts(custom_key: Option<String>) -> Value {
    let status = get_status(custom_key).await;
    status.get("accounts").cloned().unwrap_or_else(|| json!([]))
}

async fn find_or_create_auth_config(
    client: &reqwest::Client,
    api_key: &str,
    slug: &str,
) -> Result<String, String> {
    // 1. Check existing auth configs for this toolkit slug
    let list_url = format!("{}/auth_configs?toolkit_slug={}&limit=50", COMPOSIO_BASE_V3, slug);
    if let Ok(resp) = client
        .get(&list_url)
        .header("x-api-key", api_key)
        .header("Accept", "application/json")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(body) = resp.json::<Value>().await {
                let items = body
                    .get("items")
                    .and_then(|v| v.as_array())
                    .or_else(|| body.as_array())
                    .cloned()
                    .unwrap_or_default();
                for item in items {
                    let item_slug = item
                        .get("toolkit")
                        .and_then(|t| t.get("slug"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_lowercase();
                    let disabled = item
                        .get("is_disabled")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if item_slug == slug && !disabled {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            if !id.is_empty() {
                                return Ok(id.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Create a Composio-managed auth config automatically (try v3.1 then v3)
    let display_name = format!(
        "Kibo {}",
        slug.chars()
            .next()
            .map(|c| c.to_uppercase().to_string())
            .unwrap_or_default()
            + slug.get(1..).unwrap_or("")
    );
    let payload = json!({
        "toolkit": { "slug": slug },
        "auth_config": {
            "type": "use_composio_managed_auth",
            "name": display_name,
        }
    });

    let mut last_err = String::new();
    for base in [COMPOSIO_BASE_V3_1, COMPOSIO_BASE_V3] {
        let create_url = format!("{}/auth_configs", base);
        let resp = match client
            .post(&create_url)
            .header("x-api-key", api_key)
            .header("Content-Type", "application/json")
            .json(&payload)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                last_err = e.to_string();
                continue;
            }
        };

        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.is_success() {
            if let Ok(body) = serde_json::from_str::<Value>(&text) {
                let id = body
                    .get("auth_config")
                    .and_then(|c| c.get("id"))
                    .and_then(|v| v.as_str())
                    .or_else(|| body.get("id").and_then(|v| v.as_str()));
                if let Some(id_str) = id {
                    if !id_str.is_empty() {
                        return Ok(id_str.to_string());
                    }
                }
            }
        } else {
            let msg = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| {
                    v.get("error")
                        .and_then(|e| e.get("message"))
                        .or_else(|| v.get("message"))
                        .or_else(|| v.get("detail"))
                        .and_then(|m| m.as_str())
                        .map(|s| s.to_string())
                })
                .unwrap_or(text);
            last_err = format!("HTTP {}: {}", status.as_u16(), msg);
        }
    }

    Err(format!(
        "Could not create managed auth config for '{}': {}. You can also add an auth config for '{}' in your Composio dashboard.",
        slug, last_err, slug
    ))
}

pub async fn connect_app(toolkit_slug: String, custom_key: Option<String>) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({
            "success": false,
            "error": "Please enter and save your Composio API key first."
        });
    }

    let slug = toolkit_slug.trim().to_lowercase();
    if slug.is_empty() {
        return json!({ "success": false, "error": "Missing toolkit slug." });
    }

    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let auth_config_id = match find_or_create_auth_config(&client, &api_key, &slug).await {
        Ok(id) => id,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let link_url = format!("{}/connected_accounts/link", COMPOSIO_BASE_V3);
    let link_payload = json!({
        "auth_config_id": auth_config_id,
        "user_id": DEFAULT_USER_ID,
    });

    let resp = match client
        .post(&link_url)
        .header("x-api-key", &api_key)
        .header("Content-Type", "application/json")
        .json(&link_payload)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return json!({
                "success": false,
                "error": format!("Failed to reach Composio link endpoint: {}", e)
            });
        }
    };

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .or_else(|| v.get("message"))
                    .or_else(|| v.get("detail"))
                    .and_then(|m| m.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or(text);
        return json!({
            "success": false,
            "error": format!("Composio link error ({}): {}", status.as_u16(), msg)
        });
    }

    let body: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
    let redirect_url = body
        .get("redirect_url")
        .or_else(|| body.get("redirectUrl"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let connection_id = body
        .get("connected_account_id")
        .or_else(|| body.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    if redirect_url.is_empty() {
        return json!({
            "success": false,
            "error": "Composio did not return an OAuth redirect URL."
        });
    }

    let _ = services::open_url_or_path(&redirect_url);

    json!({
        "success": true,
        "redirectUrl": redirect_url,
        "authConfigId": auth_config_id,
        "connectionId": connection_id,
    })
}

pub async fn disconnect_account(account_id: String, custom_key: Option<String>) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() || account_id.trim().is_empty() {
        return json!({ "success": false, "error": "Missing API key or account ID." });
    }
    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let url = format!("{}/connected_accounts/{}", COMPOSIO_BASE_V3, account_id.trim());
    match client
        .delete(&url)
        .header("x-api-key", &api_key)
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => json!({ "success": true }),
        Ok(r) => json!({
            "success": false,
            "error": format!("HTTP {}: {}", r.status().as_u16(), r.text().await.unwrap_or_default())
        }),
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

async fn find_active_account_for_toolkit(
    client: &reqwest::Client,
    api_key: &str,
    toolkit_slug: &str,
) -> Result<Option<ConnectedAcct>, String> {
    let accounts = fetch_connected_accounts_raw(client, api_key).await?;
    let target = toolkit_slug.trim().to_lowercase();
    Ok(accounts
        .into_iter()
        .find(|a| a.slug == target && a.status == "ACTIVE"))
}

pub async fn execute_tool(
    tool_slug: String,
    toolkit_slug: String,
    arguments: Value,
    custom_key: Option<String>,
) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({
            "success": false,
            "notConnected": true,
            "error": "No Composio API key configured."
        });
    }

    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let active_acct = match find_active_account_for_toolkit(&client, &api_key, &toolkit_slug).await {
        Ok(Some(a)) => a,
        Ok(None) => {
            return json!({
                "success": false,
                "notConnected": true,
                "error": format!("{} is not connected yet. Click Connect in Kibo Apps + first.", toolkit_slug)
            });
        }
        Err(e) => return json!({ "success": false, "error": e }),
    };

    execute_tool_with_account(&client, &api_key, &tool_slug, &active_acct, arguments).await
}

async fn execute_tool_with_account(
    client: &reqwest::Client,
    api_key: &str,
    tool_slug: &str,
    acct: &ConnectedAcct,
    arguments: Value,
) -> Value {
    let url = format!("{}/tools/execute/{}", COMPOSIO_BASE_V3, tool_slug.trim());
    let payload = json!({
        "connected_account_id": acct.id,
        "user_id": acct.user_id,
        "version": "latest",
        "arguments": arguments,
    });

    let resp = match client
        .post(&url)
        .header("x-api-key", api_key)
        .header("Content-Type", "application/json")
        .json(&payload)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return json!({ "success": false, "error": e.to_string() }),
    };

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));

    if !status.is_success() {
        let msg = parsed
            .get("error")
            .and_then(|e| e.get("message").or(Some(e)))
            .and_then(|v| v.as_str())
            .or_else(|| parsed.get("message").and_then(|v| v.as_str()))
            .unwrap_or(&text);
        return json!({
            "success": false,
            "error": format!("{} failed ({}): {}", tool_slug, status.as_u16(), msg),
            "data": parsed,
        });
    }

    let successful = parsed
        .get("successful")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let err_str = parsed
        .get("error")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    json!({
        "success": successful && err_str.as_deref().unwrap_or("").is_empty(),
        "data": parsed.get("data").cloned().unwrap_or(parsed),
        "error": err_str,
    })
}

fn extract_email_for_name(val: &Value, name_query: &str) -> Option<String> {
    let q_low = name_query.trim().to_lowercase();
    let q_tokens: Vec<&str> = q_low.split_whitespace().filter(|w| w.len() >= 2).collect();
    let mut best_match: Option<String> = None;
    let mut any_email: Option<String> = None;

    fn walk(v: &Value, q_low: &str, q_tokens: &[&str], best: &mut Option<String>, any: &mut Option<String>) {
        if best.is_some() {
            return;
        }
        match v {
            Value::String(s) => {
                if s.contains('@') {
                    let s_low = s.to_lowercase();
                    // Extract clean email address token
                    for part in s.split(|c: char| {
                        c.is_whitespace() || matches!(c, '<' | '>' | ',' | ';' | '"' | '\'' | '(' | ')')
                    }) {
                        let p = part.trim();
                        if p.contains('@') && p.contains('.') && !p.starts_with('@') && !p.ends_with('@') {
                            let p_low = p.to_lowercase();
                            if p_low.contains("noreply") || p_low.contains("no-reply") {
                                continue;
                            }
                            if any.is_none() {
                                *any = Some(p.to_string());
                            }
                            if s_low.contains(q_low) || q_tokens.iter().any(|t| s_low.contains(t) || p_low.contains(t)) {
                                *best = Some(p.to_string());
                                return;
                            }
                        }
                    }
                }
            }
            Value::Array(arr) => {
                for x in arr {
                    walk(x, q_low, q_tokens, best, any);
                }
            }
            Value::Object(map) => {
                for (k, x) in map {
                    let kl = k.to_lowercase();
                    if kl.contains("sender") || kl.contains("from") || kl.contains("to") || kl.contains("email") || kl.contains("messages") || kl.contains("headers") {
                        walk(x, q_low, q_tokens, best, any);
                    }
                }
            }
            _ => {}
        }
    }

    walk(val, &q_low, &q_tokens, &mut best_match, &mut any_email);
    best_match.or(any_email)
}

pub async fn send_or_draft_email(
    recipient: String,
    subject: String,
    body: String,
    mode: String,
    custom_key: Option<String>,
) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({ "success": false, "notConnected": true, "error": "No Composio API key set." });
    }
    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let acct = match find_active_account_for_toolkit(&client, &api_key, "gmail").await {
        Ok(Some(a)) => a,
        Ok(None) => {
            return json!({
                "success": false,
                "notConnected": true,
                "error": "Gmail is not connected in Kibo Apps + yet."
            });
        }
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let mut target_email = recipient.trim().to_string();
    // If recipient is a person's name instead of an email address, look them up in recent Gmail threads!
    if !target_email.is_empty() && !target_email.contains('@') {
        let lookup = execute_tool_with_account(
            &client,
            &api_key,
            "GMAIL_FETCH_EMAILS",
            &acct,
            json!({
                "query": target_email,
                "max_results": 6,
                "include_payload": false
            }),
        )
        .await;
        if let Some(found) = extract_email_for_name(&lookup, &target_email) {
            target_email = found;
        } else {
            return json!({
                "success": false,
                "needsEmail": true,
                "error": format!("I couldn't find an email address for \"{}\" in your Gmail history. Tell me their email address and I'll send it right away.", target_email)
            });
        }
    }

    if target_email.is_empty() {
        return json!({
            "success": false,
            "needsEmail": true,
            "error": "Who should I send this email to?"
        });
    }

    let is_draft = mode.eq_ignore_ascii_case("draft");
    let tool_slug = if is_draft {
        "GMAIL_CREATE_EMAIL_DRAFT"
    } else {
        "GMAIL_SEND_EMAIL"
    };

    let res = execute_tool_with_account(
        &client,
        &api_key,
        tool_slug,
        &acct,
        json!({
            "recipient_email": target_email,
            "subject": subject,
            "body": body,
            "is_html": false
        }),
    )
    .await;

    if res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        json!({
            "success": true,
            "mode": if is_draft { "draft" } else { "sent" },
            "recipient": target_email,
            "subject": subject,
            "data": res.get("data").cloned().unwrap_or(json!({})),
        })
    } else {
        res
    }
}

pub async fn read_emails(query: Option<String>, max_results: Option<u32>, custom_key: Option<String>) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({ "success": false, "notConnected": true, "error": "No Composio API key set." });
    }
    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let acct = match find_active_account_for_toolkit(&client, &api_key, "gmail").await {
        Ok(Some(a)) => a,
        Ok(None) => {
            return json!({
                "success": false,
                "notConnected": true,
                "error": "Gmail is not connected in Kibo Apps + yet."
            });
        }
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let q = query.unwrap_or_else(|| "in:inbox".to_string());
    let max_r = max_results.unwrap_or(5).clamp(1, 15);
    let res = execute_tool_with_account(
        &client,
        &api_key,
        "GMAIL_FETCH_EMAILS",
        &acct,
        json!({
            "query": q,
            "max_results": max_r,
            "include_payload": false
        }),
    )
    .await;

    if !res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        return res;
    }

    let messages = res
        .pointer("/data/messages")
        .or_else(|| res.pointer("/data/emails"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let clean: Vec<Value> = messages
        .into_iter()
        .take(max_r as usize)
        .map(|m| {
            let from = m
                .get("sender")
                .or_else(|| m.get("from"))
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown")
                .to_string();
            let subj = m
                .get("subject")
                .and_then(|v| v.as_str())
                .unwrap_or("(No Subject)")
                .to_string();
            let preview = m
                .get("preview")
                .and_then(|p| p.get("body"))
                .or_else(|| m.get("snippet"))
                .or_else(|| m.get("messageText"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(220)
                .collect::<String>();
            let date = m
                .get("messageTimestamp")
                .or_else(|| m.get("date"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            json!({
                "from": from,
                "subject": subj,
                "snippet": preview,
                "date": date,
            })
        })
        .collect();

    json!({
        "success": true,
        "emails": clean,
        "count": clean.len(),
    })
}

pub async fn get_calendar_events(
    custom_key: Option<String>,
    time_min: Option<String>,
    time_max: Option<String>,
) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({ "success": false, "events": [], "error": "No Composio API key set." });
    }
    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "events": [], "error": e }),
    };
    let acct = match find_active_account_for_toolkit(&client, &api_key, "googlecalendar").await {
        Ok(Some(a)) => a,
        Ok(None) => {
            return json!({
                "success": false,
                "notConnected": true,
                "events": [],
                "error": "Google Calendar is not connected in Kibo Apps + yet."
            });
        }
        Err(e) => return json!({ "success": false, "events": [], "error": e }),
    };

    let now_iso = chrono::Utc::now().to_rfc3339();
    let end_iso = (chrono::Utc::now() + chrono::Duration::days(7)).to_rfc3339();
    let args = json!({
        "calendarId": "primary",
        "calendar_id": "primary",
        "timeMin": time_min.clone().unwrap_or_else(|| now_iso.clone()),
        "time_min": time_min.unwrap_or(now_iso),
        "timeMax": time_max.clone().unwrap_or_else(|| end_iso.clone()),
        "time_max": time_max.unwrap_or(end_iso),
        "singleEvents": true,
        "single_events": true,
        "orderBy": "startTime",
        "order_by": "startTime",
        "maxResults": 15,
        "max_results": 15,
    });

    let mut res = execute_tool_with_account(
        &client,
        &api_key,
        "GOOGLECALENDAR_EVENTS_LIST",
        &acct,
        args.clone(),
    )
    .await;
    if !res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        res = execute_tool_with_account(
            &client,
            &api_key,
            "GOOGLECALENDAR_FIND_EVENT",
            &acct,
            args,
        )
        .await;
    }

    if !res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
        return json!({
            "success": false,
            "events": [],
            "error": res.get("error").cloned().unwrap_or(json!("Failed to load calendar events"))
        });
    }

    let raw_items = res
        .pointer("/data/items")
        .or_else(|| res.pointer("/data/events"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let events: Vec<Value> = raw_items
        .into_iter()
        .map(|ev| {
            let title = ev
                .get("summary")
                .and_then(|v| v.as_str())
                .unwrap_or("Untitled Event")
                .to_string();
            let start = ev
                .pointer("/start/dateTime")
                .or_else(|| ev.pointer("/start/date"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let end = ev
                .pointer("/end/dateTime")
                .or_else(|| ev.pointer("/end/date"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let location = ev
                .get("location")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let id = ev
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            json!({
                "id": id,
                "title": title,
                "summary": title,
                "start": start,
                "end": end,
                "location": location,
            })
        })
        .collect();

    json!({
        "success": true,
        "events": events,
    })
}

pub async fn create_calendar_event(
    summary: String,
    start_time: String,
    end_time: Option<String>,
    description: Option<String>,
    attendees: Option<Vec<String>>,
    custom_key: Option<String>,
) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({ "success": false, "notConnected": true, "error": "No Composio API key set." });
    }
    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let acct = match find_active_account_for_toolkit(&client, &api_key, "googlecalendar").await {
        Ok(Some(a)) => a,
        Ok(None) => {
            return json!({
                "success": false,
                "notConnected": true,
                "error": "Google Calendar is not connected in Kibo Apps + yet."
            });
        }
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let mut args = json!({
        "calendar_id": "primary",
        "summary": summary,
        "start_datetime": start_time,
        "start_time": start_time,
        "description": description.unwrap_or_default(),
    });
    if let Some(et) = end_time {
        if !et.trim().is_empty() {
            args["end_time"] = json!(et);
        }
    }
    if let Some(att) = attendees {
        if !att.is_empty() {
            args["attendees"] = json!(att);
            args["attendee_emails"] = json!(att);
        }
    }

    execute_tool_with_account(&client, &api_key, "GOOGLECALENDAR_CREATE_EVENT", &acct, args).await
}

fn norm_name(s: &str) -> String {
    s.trim()
        .trim_start_matches('#')
        .trim_start_matches('@')
        .to_lowercase()
}

pub async fn send_chat_message(
    platform: String,
    target: String,
    server_name: Option<String>,
    message: String,
    custom_key: Option<String>,
) -> Value {
    let api_key = resolve_api_key(custom_key);
    if api_key.is_empty() {
        return json!({ "success": false, "notConnected": true, "error": "No Composio API key set." });
    }
    let client = match build_client() {
        Ok(c) => c,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let plat = platform.trim().to_lowercase();
    let target_norm = norm_name(&target);
    if target_norm.is_empty() || message.trim().is_empty() {
        return json!({ "success": false, "error": "Please specify who or which channel to message and what to say." });
    }

    if plat == "slack" {
        let acct = match find_active_account_for_toolkit(&client, &api_key, "slack").await {
            Ok(Some(a)) => a,
            Ok(None) => {
                return json!({
                    "success": false,
                    "notConnected": true,
                    "error": "Slack is not connected in Kibo Apps + yet."
                });
            }
            Err(e) => return json!({ "success": false, "error": e }),
        };

        let mut resolved_channel_id: Option<String> = None;
        let mut resolved_label = target.clone();

        // 1. Try matching Slack channel name
        let ch_res = execute_tool_with_account(
            &client,
            &api_key,
            "SLACK_LIST_ALL_CHANNELS",
            &acct,
            json!({ "types": "public_channel,private_channel", "limit": 200 }),
        )
        .await;
        if let Some(channels) = ch_res
            .pointer("/data/channels")
            .or_else(|| ch_res.pointer("/data/data/channels"))
            .and_then(|v| v.as_array())
        {
            for ch in channels {
                let name = ch.get("name").and_then(|v| v.as_str()).unwrap_or_default();
                let id = ch.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                if !id.is_empty() && (norm_name(name) == target_norm || id.eq_ignore_ascii_case(target.trim())) {
                    resolved_channel_id = Some(id.to_string());
                    resolved_label = format!("#{}", name);
                    break;
                }
            }
        }

        // 2. If not a channel, try matching a Slack user by display name / real name / username for a DM
        if resolved_channel_id.is_none() {
            let users_res = execute_tool_with_account(
                &client,
                &api_key,
                "SLACK_LIST_ALL_USERS",
                &acct,
                json!({ "limit": 200 }),
            )
            .await;
            if let Some(members) = users_res
                .pointer("/data/members")
                .or_else(|| users_res.pointer("/data/users"))
                .and_then(|v| v.as_array())
            {
                for u in members {
                    let uid = u.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                    let uname = u.get("name").and_then(|v| v.as_str()).unwrap_or_default();
                    let real = u
                        .get("real_name")
                        .or_else(|| u.pointer("/profile/real_name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    let disp = u
                        .pointer("/profile/display_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default();
                    let matches = norm_name(uname) == target_norm
                        || norm_name(real) == target_norm
                        || norm_name(disp) == target_norm
                        || norm_name(real).contains(&target_norm)
                        || norm_name(disp).contains(&target_norm);
                    if !uid.is_empty() && matches {
                        resolved_channel_id = Some(uid.to_string());
                        resolved_label = if !real.is_empty() { real.to_string() } else { uname.to_string() };
                        break;
                    }
                }
            }
        }

        let channel_arg = resolved_channel_id.unwrap_or_else(|| target.trim().to_string());
        let mut send_res = execute_tool_with_account(
            &client,
            &api_key,
            "SLACK_SEND_MESSAGE",
            &acct,
            json!({ "channel": channel_arg, "text": message }),
        )
        .await;
        if !send_res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
            send_res = execute_tool_with_account(
                &client,
                &api_key,
                "SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL",
                &acct,
                json!({ "channel": channel_arg, "text": message }),
            )
            .await;
        }
        if send_res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
            return json!({
                "success": true,
                "platform": "Slack",
                "target": resolved_label,
                "data": send_res.get("data").cloned().unwrap_or(json!({})),
            });
        }
        return send_res;
    }

    if plat == "discord" || plat == "discordbot" {
        let bot_acct = find_active_account_for_toolkit(&client, &api_key, "discordbot")
            .await
            .ok()
            .flatten();
        let user_acct = find_active_account_for_toolkit(&client, &api_key, "discord")
            .await
            .ok()
            .flatten();

        let Some(acct) = bot_acct else {
            if user_acct.is_some() {
                return json!({
                    "success": false,
                    "error": "Discord's official user OAuth does not permit posting messages as your personal account. Connect 'Discord Bot' in Kibo Apps + (with your bot invited to your server) to send server channel messages autonomously."
                });
            }
            return json!({
                "success": false,
                "notConnected": true,
                "error": "Discord Bot is not connected in Kibo Apps + yet. Connect Discord Bot in Apps + to send server channel messages."
            });
        };

        // Handle Discord window-title targets like "#general | Halal Habibi (Halal Server) - Discord"
        let (parsed_target, parsed_server) = if let Some((left, right)) = target.split_once('|') {
            let clean_ch = left.trim().to_string();
            let clean_srv = right
                .trim()
                .trim_end_matches("- Discord")
                .trim_end_matches("Discord")
                .trim()
                .to_string();
            let srv = server_name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| if clean_srv.is_empty() { None } else { Some(clean_srv) });
            (clean_ch, srv)
        } else {
            (target.trim().to_string(), server_name.clone())
        };

        let ch_norm = norm_name(&parsed_target);
        let ch_alnum: String = ch_norm.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
        let srv_norm = parsed_server.as_deref().map(norm_name).unwrap_or_default();
        let mut channel_id: Option<String> = None;
        let mut resolved_label = parsed_target.clone();
        let mut discovered_channels: Vec<String> = Vec::new();
        let mut discovered_guild_names: Vec<String> = Vec::new();

        // If target is already a numeric Discord snowflake ID, use it directly
        if parsed_target.len() >= 16 && parsed_target.chars().all(|c| c.is_ascii_digit()) {
            channel_id = Some(parsed_target.clone());
        } else {
            let mut guilds: Vec<(String, String)> = Vec::new();

            // 1. Primary: DISCORDBOT_GET_CONNECTED_GUILD (official v3 endpoint for the installed bot's server)
            let conn_guild_res = execute_tool_with_account(
                &client,
                &api_key,
                "DISCORDBOT_GET_CONNECTED_GUILD",
                &acct,
                json!({}),
            )
            .await;
            if let Some(d) = conn_guild_res.get("data") {
                let gid = d
                    .get("id")
                    .or_else(|| d.pointer("/guild/id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                let gname = d
                    .get("name")
                    .or_else(|| d.pointer("/guild/name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Discord Server");
                if !gid.is_empty() {
                    guilds.push((gid.to_string(), gname.to_string()));
                }
            }

            // 2. Fallback: DISCORD_LIST_MY_GUILDS via linked personal Discord account (data.details array)
            if let Some(ref u_acct) = user_acct {
                let user_guilds_res = execute_tool_with_account(
                    &client,
                    &api_key,
                    "DISCORD_LIST_MY_GUILDS",
                    u_acct,
                    json!({}),
                )
                .await;
                let extra = user_guilds_res
                    .pointer("/data/details")
                    .or_else(|| user_guilds_res.pointer("/data/guilds"))
                    .or_else(|| user_guilds_res.pointer("/data"))
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                for g in extra {
                    let gid = g.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                    let gname = g.get("name").and_then(|v| v.as_str()).unwrap_or_default();
                    if !gid.is_empty() && !guilds.iter().any(|(id, _)| id == gid) {
                        guilds.push((gid.to_string(), gname.to_string()));
                    }
                }
            }

            // Prioritize guilds whose name matches srv_norm (if given), then fall back to all bot guilds
            if !srv_norm.is_empty() {
                guilds.sort_by_key(|(_, name)| {
                    let gn = norm_name(name);
                    if gn == srv_norm {
                        0
                    } else if gn.contains(&srv_norm) || srv_norm.contains(&gn) {
                        1
                    } else {
                        2
                    }
                });
            }

            for (gid, gname) in guilds {
                let chs_res = execute_tool_with_account(
                    &client,
                    &api_key,
                    "DISCORDBOT_LIST_GUILD_CHANNELS",
                    &acct,
                    json!({ "guild_id": gid }),
                )
                .await;
                if !chs_res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
                    continue;
                }
                let chs = chs_res
                    .pointer("/data/channels")
                    .or_else(|| chs_res.pointer("/data/details"))
                    .or_else(|| chs_res.pointer("/data"))
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if chs.is_empty() {
                    continue;
                }
                discovered_guild_names.push(gname.clone());

                // Only match text-capable channels (0=text, 5=announcement, 10/11/12=threads), never categories (4) or voice (2)
                let text_chs: Vec<(String, String)> = chs
                    .iter()
                    .filter_map(|ch| {
                        let ctype = ch.get("type").and_then(|v| v.as_i64()).unwrap_or(0);
                        if !matches!(ctype, 0 | 5 | 10 | 11 | 12) {
                            return None;
                        }
                        let cid = ch.get("id").and_then(|v| v.as_str()).unwrap_or_default();
                        let cname = ch.get("name").and_then(|v| v.as_str()).unwrap_or_default();
                        if cid.is_empty() || cname.is_empty() {
                            return None;
                        }
                        Some((cid.to_string(), cname.to_string()))
                    })
                    .collect();

                for (_, cname) in &text_chs {
                    if discovered_channels.len() < 12 {
                        discovered_channels.push(format!("#{}", cname));
                    }
                }

                // Pass 1: exact normalized match
                if let Some((cid, cname)) = text_chs.iter().find(|(_, cname)| norm_name(cname) == ch_norm) {
                    channel_id = Some(cid.clone());
                    resolved_label = format!("#{} in {}", cname, gname);
                    break;
                }
                // Pass 2: alphanumeric-only match (handles symbol/prefix characters in channel names)
                if !ch_alnum.is_empty() {
                    if let Some((cid, cname)) = text_chs.iter().find(|(_, cname)| {
                        let a: String = norm_name(cname)
                            .chars()
                            .filter(|c| c.is_ascii_alphanumeric())
                            .collect();
                        a == ch_alnum
                    }) {
                        channel_id = Some(cid.clone());
                        resolved_label = format!("#{} in {}", cname, gname);
                        break;
                    }
                }
                // Pass 3: substring match
                if !ch_norm.is_empty() {
                    if let Some((cid, cname)) = text_chs
                        .iter()
                        .find(|(_, cname)| norm_name(cname).contains(&ch_norm))
                    {
                        channel_id = Some(cid.clone());
                        resolved_label = format!("#{} in {}", cname, gname);
                        break;
                    }
                }
            }
        }

        let Some(cid) = channel_id else {
            let hint = if !discovered_channels.is_empty() {
                format!(
                    " Available channels in {}: {}.",
                    discovered_guild_names.join(", "),
                    discovered_channels.join(", ")
                )
            } else {
                " Make sure Discord Bot is connected in Apps + and invited to your server with View Channels & Send Messages permission.".to_string()
            };
            return json!({
                "success": false,
                "error": format!("Could not find channel \"{}\" on Discord.{}", parsed_target, hint)
            });
        };

        let send_res = execute_tool_with_account(
            &client,
            &api_key,
            "DISCORDBOT_CREATE_MESSAGE",
            &acct,
            json!({
                "channel_id": cid,
                "content": message,
            }),
        )
        .await;

        if send_res.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
            return json!({
                "success": true,
                "platform": "Discord",
                "target": resolved_label,
                "data": send_res.get("data").cloned().unwrap_or(json!({})),
            });
        }
        return send_res;
    }

    json!({
        "success": false,
        "error": format!("Unsupported messaging platform '{}'. Supported via Composio: Slack and Discord Bot.", platform)
    })
}
