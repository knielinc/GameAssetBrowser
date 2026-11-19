//! MCP (Model Context Protocol) server, so coding agents can drive the app.
//!
//! TRANSPORT. Streamable HTTP over a loopback TCP port — the one MCP transport
//! that works for a long-running GUI process. stdio would need the agent to
//! SPAWN us, which is the wrong way round for a desktop app the user already
//! has open. The server is deliberately minimal: a plain JSON response to every
//! POST, no SSE stream (a GET returns 405, which the spec allows for servers
//! that have nothing to push), no session ids (DELETE is a no-op 200). Every
//! MCP client that speaks Streamable HTTP — Claude Code, Cursor, the reference
//! SDKs — handles exactly this shape.
//!
//! WHO ANSWERS. Rust holds no library: the scanner streams files to the
//! webview and keeps nothing (see scanner.rs), and selection, filters and the
//! player all live in the frontend stores. So this module is a TRANSPORT ONLY.
//! `tools/list` and `tools/call` are forwarded to the webview as an
//! `mcp:request` event, the frontend's dispatcher (src/mcp/server.ts) answers
//! through the `mcp_respond` command, and the HTTP thread blocks on a channel
//! in between. The tool catalogue therefore has exactly one definition, in the
//! place that can also execute it.
//!
//! SECURITY. Same reasoning as celsock.rs, with one difference: the token is
//! NOT per-launch. An agent's config file has to name it, so it is minted by
//! the frontend, persisted in settings.json, and shown in the settings UI with
//! a copy button. The controls:
//!
//!   * bound to `127.0.0.1` only — never routable, never a firewall prompt;
//!   * `Authorization: Bearer <token>` required on every request, compared in
//!     constant time; a miss is a 401 with no body;
//!   * any request carrying an `Origin` header is refused with 403. Agents
//!     never send one; browsers always do. That closes DNS rebinding and the
//!     "a web page talks to localhost" class outright, which the MCP spec calls
//!     out as the one thing a local HTTP server MUST validate;
//!   * the user turns it on. Off by default; nothing listens until the toggle in
//!     Settings → Agent access is flipped, and it stops the moment it is off.
//!
//! What an authenticated agent can do is bounded by the tool set the frontend
//! exposes — browse, select, filter, preview, play, favorite, reveal — i.e. what
//! the user could do with the mouse. No tool writes to the user's files.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

/// The MCP spec revision we implement. Clients negotiate down to this if they
/// ask for something newer.
const PROTOCOL_VERSION: &str = "2025-06-18";
/// Earlier revisions whose Streamable HTTP shape is identical for our purposes.
const SUPPORTED_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
/// How long a tool call may wait on the webview. Long enough for a rescan or a
/// slow fullscreen preview to settle, short enough that a wedged frontend
/// doesn't pile up threads forever.
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(60);
/// A tool call body is a few hundred bytes; anything past this is not MCP.
const MAX_BODY: usize = 4 * 1024 * 1024;
/// Per-connection socket read timeout, so a client that connects and goes
/// silent cannot hold a thread.
const READ_TIMEOUT: Duration = Duration::from_secs(15);

pub const EVT_REQUEST: &str = "mcp:request";

struct Running {
    port: u16,
    stop: Arc<AtomicBool>,
    /// The accept loop, joined on stop so the socket is provably closed
    /// before anyone tries to bind the same port again.
    thread: Option<std::thread::JoinHandle<()>>,
}

/// Managed state: the live listener (if any) and the table of requests waiting
/// on the webview's answer.
#[derive(Default)]
pub struct McpState {
    running: parking_lot::Mutex<Option<Running>>,
    pending: parking_lot::Mutex<HashMap<u64, crossbeam_channel::Sender<Value>>>,
    next_id: AtomicU64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub running: bool,
    pub port: Option<u16>,
}

/// Start listening on `127.0.0.1:port` (0 = let the OS pick). Any previous
/// listener is stopped first, so toggling the port in settings is one call.
/// Returns the bound port.
#[tauri::command]
pub fn mcp_start(app: AppHandle, port: u16, token: String) -> Result<u16, String> {
    if token.len() < 16 {
        return Err("token too short".into());
    }
    stop_listener(&app);
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse {
            format!("port {port} is already in use")
        } else {
            e.to_string()
        }
    })?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));
    let token = Arc::new(token);
    let thread = {
        let app = app.clone();
        let stop = Arc::clone(&stop);
        std::thread::Builder::new()
            .name("mcp-accept".into())
            .spawn(move || {
                for stream in listener.incoming() {
                    // `stop_listener` flips the flag and then connects once to
                    // wake this accept; that wake-up connection lands here and
                    // is dropped with the listener.
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(stream) = stream else { continue };
                    let app = app.clone();
                    let token = Arc::clone(&token);
                    std::thread::spawn(move || {
                        if let Err(e) = serve(stream, &app, &token) {
                            eprintln!("[mcp] {e}");
                        }
                    });
                }
            })
            .map_err(|e| e.to_string())?
    };
    *app.state::<McpState>().running.lock() = Some(Running {
        port: bound,
        stop,
        thread: Some(thread),
    });
    eprintln!("[mcp] listening on 127.0.0.1:{bound}");
    Ok(bound)
}

#[tauri::command]
pub fn mcp_stop(app: AppHandle) {
    stop_listener(&app);
}

#[tauri::command]
pub fn mcp_status(app: AppHandle) -> McpStatus {
    let state = app.state::<McpState>();
    let running = state.running.lock();
    McpStatus {
        running: running.is_some(),
        port: running.as_ref().map(|r| r.port),
    }
}

/// The webview's answer to one bridged request. `response` is either
/// `{"result": …}` or `{"error": {"code", "message"}}` — forwarded verbatim
/// into the JSON-RPC reply. An unknown id (the HTTP side already timed out)
/// is dropped silently.
#[tauri::command]
pub fn mcp_respond(app: AppHandle, id: u64, response: Value) {
    let tx = app.state::<McpState>().pending.lock().remove(&id);
    if let Some(tx) = tx {
        let _ = tx.send(response);
    }
}

fn stop_listener(app: &AppHandle) {
    let prev = app.state::<McpState>().running.lock().take();
    if let Some(mut r) = prev {
        r.stop.store(true, Ordering::SeqCst);
        // Wake the blocking accept so the loop sees the flag and drops the
        // listener. A failed connect means it is already gone.
        let _ = TcpStream::connect_timeout(
            &(Ipv4Addr::LOCALHOST, r.port).into(),
            Duration::from_millis(200),
        );
        // Wait for the loop to actually exit. Without this a restart on the
        // SAME port (token regenerated, page reloaded, toggle flicked) raced
        // the old thread still holding the socket and failed "port in use".
        if let Some(t) = r.thread.take() {
            let _ = t.join();
        }
        eprintln!("[mcp] stopped");
    }
}

// ---- HTTP ------------------------------------------------------------------

struct HttpRequest {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl HttpRequest {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Parse one HTTP/1.1 request. Only what MCP clients actually send: a request
/// line, headers, and a Content-Length body (no chunked uploads).
fn read_request(stream: &mut TcpStream) -> Result<HttpRequest, String> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or("empty request line")?.to_string();
    let target = parts.next().ok_or("missing request target")?.to_string();
    // Drop any query string — nothing here is keyed on one.
    let path = target.split('?').next().unwrap_or("/").to_string();

    let mut headers = Vec::new();
    loop {
        let mut h = String::new();
        reader.read_line(&mut h).map_err(|e| e.to_string())?;
        let h = h.trim_end_matches(['\r', '\n']);
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    let len: usize = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    if len > MAX_BODY {
        return Err(format!("body too large ({len} bytes)"));
    }
    let mut body = vec![0u8; len];
    if len > 0 {
        reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    }
    Ok(HttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn write_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    extra: &[(&str, &str)],
    body: &[u8],
) -> std::io::Result<()> {
    let mut out = format!("HTTP/1.1 {status} {reason}\r\n");
    out.push_str("Connection: close\r\n");
    out.push_str("Cache-Control: no-store\r\n");
    for (k, v) in extra {
        out.push_str(k);
        out.push_str(": ");
        out.push_str(v);
        out.push_str("\r\n");
    }
    out.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
    stream.write_all(out.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn serve(mut stream: TcpStream, app: &AppHandle, token: &str) -> Result<(), String> {
    stream.set_read_timeout(Some(READ_TIMEOUT)).ok();
    stream.set_nodelay(true).ok();
    let req = match read_request(&mut stream) {
        Ok(r) => r,
        Err(e) => {
            let _ = write_response(&mut stream, 400, "Bad Request", &[], b"");
            return Err(format!("bad request: {e}"));
        }
    };

    // A browser is the only client that sends Origin. There is no legitimate
    // browser caller, so its presence alone is the refusal — see module docs.
    if req.header("origin").is_some() {
        write_response(&mut stream, 403, "Forbidden", &[], b"").map_err(|e| e.to_string())?;
        return Err("refused request carrying an Origin header".into());
    }
    let supplied = req
        .header("authorization")
        .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
        .unwrap_or("");
    if !crate::celsock::ct_eq(supplied.trim(), token) {
        write_response(
            &mut stream,
            401,
            "Unauthorized",
            &[("WWW-Authenticate", "Bearer realm=\"Game Asset Browser MCP\"")],
            b"",
        )
        .map_err(|e| e.to_string())?;
        return Err("refused request with bad or missing bearer token".into());
    }
    if req.path != "/mcp" && req.path != "/" {
        write_response(&mut stream, 404, "Not Found", &[], b"").map_err(|e| e.to_string())?;
        return Ok(());
    }

    match req.method.as_str() {
        "POST" => {}
        // Stateless server: there is no session to end, but a client that
        // sends DELETE on shutdown deserves a clean 200 rather than a 405.
        "DELETE" => {
            return write_response(&mut stream, 200, "OK", &[], b"").map_err(|e| e.to_string());
        }
        // No server-initiated stream. 405 is the spec's documented answer.
        _ => {
            return write_response(&mut stream, 405, "Method Not Allowed", &[("Allow", "POST, DELETE")], b"")
                .map_err(|e| e.to_string());
        }
    }

    let parsed: Value = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(e) => {
            let err = rpc_error(Value::Null, -32700, &format!("parse error: {e}"));
            let body = serde_json::to_vec(&err).unwrap_or_default();
            return write_response(&mut stream, 200, "OK", &[("Content-Type", "application/json")], &body)
                .map_err(|e| e.to_string());
        }
    };

    // A batch is an array of messages; answer the requests among them in
    // order. Notifications (no id) and client responses produce no reply.
    let (messages, batched) = match parsed {
        Value::Array(items) => (items, true),
        other => (vec![other], false),
    };
    let mut replies: Vec<Value> = Vec::new();
    for msg in messages {
        if let Some(reply) = handle_message(app, msg) {
            replies.push(reply);
        }
    }
    if replies.is_empty() {
        return write_response(&mut stream, 202, "Accepted", &[], b"").map_err(|e| e.to_string());
    }
    let body = if batched {
        serde_json::to_vec(&Value::Array(replies))
    } else {
        serde_json::to_vec(&replies[0])
    }
    .unwrap_or_default();
    write_response(&mut stream, 200, "OK", &[("Content-Type", "application/json")], &body)
        .map_err(|e| e.to_string())
}

// ---- JSON-RPC --------------------------------------------------------------

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// One JSON-RPC message in → at most one reply out.
fn handle_message(app: &AppHandle, msg: Value) -> Option<Value> {
    let Some(method) = msg.get("method").and_then(Value::as_str) else {
        return None; // a client response to something we never sent; ignore
    };
    let id = msg.get("id").cloned();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let Some(id) = id else {
        // Notification. `notifications/initialized` is the one we expect;
        // anything else is harmless to drop.
        return None;
    };
    if id.is_null() {
        return None;
    }

    Some(match method {
        "initialize" => {
            let requested = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(PROTOCOL_VERSION);
            let version = if SUPPORTED_VERSIONS.contains(&requested) {
                requested
            } else {
                PROTOCOL_VERSION
            };
            rpc_result(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": {
                        "name": "game-asset-browser",
                        "title": "Game Asset Browser",
                        "version": app.package_info().version.to_string(),
                    },
                    "instructions": "Drives the user's open Game Asset Browser window: list and search the scanned library (audio, 2D, 3D, documents, video), select and preview files, play audio, switch tabs, scope folders, and manage favorites/collections. File paths are absolute and must come from list/search results.",
                }),
            )
        }
        "ping" => rpc_result(id, json!({})),
        // Not advertised in capabilities, but a client that probes anyway gets
        // an honest empty list instead of a method-not-found.
        "resources/list" => rpc_result(id, json!({ "resources": [] })),
        "resources/templates/list" => rpc_result(id, json!({ "resourceTemplates": [] })),
        "prompts/list" => rpc_result(id, json!({ "prompts": [] })),
        "tools/list" | "tools/call" => match bridge(app, method, params) {
            Ok(Value::Object(mut o)) if o.contains_key("error") => {
                let err = o.remove("error").unwrap_or(Value::Null);
                let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32000);
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("tool failed")
                    .to_string();
                rpc_error(id, code, &message)
            }
            Ok(Value::Object(mut o)) => {
                rpc_result(id, o.remove("result").unwrap_or(Value::Null))
            }
            Ok(other) => rpc_result(id, other),
            Err(e) => rpc_error(id, -32000, &e),
        },
        _ => rpc_error(id, -32601, &format!("method not found: {method}")),
    })
}

/// Forward a request to the webview and block for its answer.
fn bridge(app: &AppHandle, method: &str, params: Value) -> Result<Value, String> {
    let state = app.state::<McpState>();
    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = crossbeam_channel::bounded::<Value>(1);
    state.pending.lock().insert(id, tx);
    if let Err(e) = app.emit(EVT_REQUEST, json!({ "id": id, "method": method, "params": params })) {
        state.pending.lock().remove(&id);
        return Err(format!("could not reach the app window: {e}"));
    }
    match rx.recv_timeout(BRIDGE_TIMEOUT) {
        Ok(v) => Ok(v),
        Err(_) => {
            state.pending.lock().remove(&id);
            Err("the app window did not answer in time".into())
        }
    }
}
