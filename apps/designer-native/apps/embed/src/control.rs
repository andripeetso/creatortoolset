//! The loopback control server the host app and the assistant's tools drive the Designer through: each JSON line
//! `{"token", "id", "method", "params", "timeoutMs"?}` is queued for the UI thread, and the reply line
//! `{"id", "ok", "result" | "error"}` is written once a frame has handled it. The methods are FigCraft's control
//! protocol (`engine.execute`, `document.inspect`, `ui.render`, ...): every command a person has in the menus.
//!
//! A connection's first line must carry the token the host made for this run, so no other program on the computer and
//! no web page can drive it. A request the host passes on for someone else (its page, an AI's tool) names the folders
//! its files must lie in (`"roots": {"read": [...], "write": [...]}`): the engine then refuses every other path, and
//! the network with it.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use figcraft_engine::file_access::Roots;
use figcraft_ui_egui::{ControlReply, ControlRequest, RequestGate, RequestState};
use serde_json::{Value, json};

/// Requests read from the sockets, for the next frame.
pub type Queue = Arc<Mutex<Vec<ControlRequest>>>;
/// Asks the host for a frame, from any thread.
pub type Wake = Arc<dyn Fn() + Send + Sync>;

const MAX_LINE: usize = 32 * 1024 * 1024;
/// As many as the UI takes in at once: more would only wait behind them.
const MAX_QUEUED: usize = 8;
const TIMEOUT: Duration = Duration::from_secs(60);
/// The longest a request's `timeoutMs` can make it wait.
const MAX_TIMEOUT: Duration = Duration::from_secs(600);
/// How long a new connection has to show the token.
const TOKEN_WAIT: Duration = Duration::from_secs(5);

/// A control server that is serving; dropping it stops it.
pub struct Server {
    port: u16,
    stop: Arc<AtomicBool>,
}

impl Server {
    /// Serves 127.0.0.1:`port` on a thread of its own.
    pub fn start(port: u16, token: String, queue: Queue, wake: Wake) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", port))?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stop);
        let token: Arc<str> = token.into();
        std::thread::Builder::new().name("designer-control".into()).spawn(move || {
            for stream in listener.incoming() {
                if stopped.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else {
                    // out of file descriptors, say: retrying at once would keep a core busy
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                };
                let (token, queue, wake, stopped) = (Arc::clone(&token), Arc::clone(&queue), Arc::clone(&wake), Arc::clone(&stopped));
                let spawned = std::thread::Builder::new().name("designer-control-conn".into()).spawn(move || {
                    if let Err(error) = serve(stream, &token, &queue, &wake, &stopped) {
                        log::debug!("control connection ended: {error}");
                    }
                });
                if let Err(error) = spawned {
                    log::error!("control connection thread: {error}");
                }
            }
        })?;
        Ok(Self { port, stop })
    }

    pub fn port(&self) -> u16 {
        self.port
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        // the accepting thread wakes on a connection of our own and sees the flag
        if !self.stop.swap(true, Ordering::SeqCst) {
            let _ = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], self.port)), Duration::from_millis(500));
        }
    }
}

/// Moves what the sockets queued to the UI's own queue, never past what it takes in at once.
pub fn drain(queue: &Queue, target: &mut Vec<ControlRequest>) {
    target.retain(|request| !request.is_cancelled());
    let mut queue = queue.lock().unwrap_or_else(PoisonError::into_inner);
    queue.retain(|request| !request.is_cancelled());
    let count = queue.len().min(MAX_QUEUED.saturating_sub(target.len()));
    target.extend(queue.drain(..count));
}

/// Whether `given` is the token, in time that does not depend on where they differ.
pub fn tokens_match(given: &str, want: &str) -> bool {
    let (given, want) = (given.as_bytes(), want.as_bytes());
    given.len() == want.len() && !want.is_empty() && given.iter().zip(want).fold(0u8, |differ, (a, b)| differ | (a ^ b)) == 0
}

fn refusal(id: &Value, error: &str) -> Value {
    json!({"id": id, "ok": false, "error": error})
}

/// One connection: a line in, a reply out, until the client closes it or sends something that is no request.
fn serve(mut out: TcpStream, token: &str, queue: &Queue, wake: &Wake, stopped: &AtomicBool) -> std::io::Result<()> {
    out.set_read_timeout(Some(TOKEN_WAIT))?;
    out.set_write_timeout(Some(TIMEOUT))?;
    let mut reader = BufReader::new(out.try_clone()?);
    let mut shown = false;
    loop {
        let mut line = Vec::new();
        if (&mut reader).take(MAX_LINE as u64 + 1).read_until(b'\n', &mut line)? == 0 || stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        if line.len() > MAX_LINE {
            return writeln!(out, "{}", refusal(&Value::Null, "message too large"));
        }
        // a line that is not JSON ends the connection: a web page can make a browser send an HTTP request here, and
        // the lines of its body must never run as commands
        let Ok(request) = serde_json::from_slice::<Value>(&line) else {
            return writeln!(out, "{}", refusal(&Value::Null, "bad JSON"));
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        if !shown {
            if !request.get("token").and_then(Value::as_str).is_some_and(|given| tokens_match(given, token)) {
                return writeln!(out, "{}", refusal(&id, "this control channel needs its token with the first request"));
            }
            shown = true;
            // the host keeps its connection between requests
            out.set_read_timeout(None)?;
        }
        let method = request.get("method").and_then(Value::as_str).unwrap_or_default().to_string();
        let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
        let waits = request.get("timeoutMs").and_then(Value::as_u64).map_or(TIMEOUT, |ms| Duration::from_millis(ms).min(MAX_TIMEOUT));
        let reply = match roots(request.get("roots")) {
            Ok(roots) => run(id, method, params, roots, waits, queue, wake),
            // folders that do not read are never taken for none: the request does not run
            Err(error) => refusal(&id, &error),
        };
        writeln!(out, "{reply}")?;
    }
}

/// The folders a request names for its files; `None` when it names none (the host's own request).
fn roots(named: Option<&Value>) -> Result<Option<Arc<Roots>>, String> {
    let Some(named) = named.filter(|named| !named.is_null()) else { return Ok(None) };
    let folders = |key: &str| -> Result<Vec<String>, String> {
        match named.get(key) {
            None => Ok(Vec::new()),
            Some(list) => serde_json::from_value(list.clone()).map_err(|_| format!("`roots.{key}` is a list of folders")),
        }
    };
    if !named.is_object() {
        return Err("`roots` is {read: [folders], write: [folders]}".into());
    }
    Roots::new(&folders("read")?, &folders("write")?).map(|roots| Some(Arc::new(roots)))
}

/// Queues one request for the UI, its files kept to `roots`, and waits up to `waits` for its reply line.
fn run(id: Value, method: String, params: Value, roots: Option<Arc<Roots>>, waits: Duration, queue: &Queue, wake: &Wake) -> Value {
    let (reply, answer) = std::sync::mpsc::channel::<ControlReply>();
    let gate = RequestGate::new();
    {
        let mut pending = queue.lock().unwrap_or_else(PoisonError::into_inner);
        pending.retain(|request| !request.is_cancelled());
        if pending.len() >= MAX_QUEUED {
            return refusal(&id, "control request queue is full");
        }
        pending.push(ControlRequest { id: id.clone(), method, params, reply, state: gate.clone(), roots });
    }
    wake();
    let answered = match answer.recv_timeout(waits) {
        Ok(reply) => Ok(reply),
        Err(RecvTimeoutError::Disconnected) => Err("the Designer closed before answering"),
        // the UI and this wait settle one request under its gate: a reply that got there first is the answer
        Err(RecvTimeoutError::Timeout) => match gate.cancel_if_open() {
            RequestState::Replied => answer.try_recv().map_err(|_| "the Designer closed before answering"),
            RequestState::Running => {
                answer.try_recv().map_err(|_| "the Designer is still running this request: it will take effect when it finishes, but its reply is lost")
            }
            RequestState::Open | RequestState::Cancelled => Err("timed out before the Designer started this request: it was not applied"),
        },
    };
    match answered {
        Ok(ControlReply { id, result: Ok(result) }) => json!({"id": id, "ok": true, "result": result}),
        Ok(ControlReply { id, result: Err(error) }) => refusal(&id, &error),
        Err(error) => refusal(&id, error),
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpStream;
    use std::sync::{Arc, Mutex};

    use figcraft_ui_egui::ControlReply;
    use serde_json::{Value, json};

    use super::{Queue, Server, drain, tokens_match};

    fn ask(stream: &mut TcpStream, line: &str) -> Value {
        writeln!(stream, "{line}").unwrap();
        let mut reply = String::new();
        BufReader::new(stream.try_clone().unwrap()).read_line(&mut reply).unwrap();
        serde_json::from_str(&reply).unwrap()
    }

    /// A UI that answers every request it is woken for with its own method.
    fn answering(queue: &Queue) -> super::Wake {
        let queue = Arc::clone(queue);
        Arc::new(move || {
            let mut taken = Vec::new();
            drain(&queue, &mut taken);
            for request in taken {
                request.state.commit(|| {
                    request.reply.send(ControlReply { id: request.id.clone(), result: Ok(json!({"ran": request.method, "confined": request.roots.is_some()})) })
                });
            }
        })
    }

    #[test]
    fn a_request_with_the_token_reaches_the_ui_and_one_without_never_does() {
        let queue: Queue = Arc::new(Mutex::new(Vec::new()));
        let server = Server::start(0, "s3cret".into(), Arc::clone(&queue), answering(&queue)).unwrap();
        let mut held = TcpStream::connect(("127.0.0.1", server.port())).unwrap();
        let reply = ask(&mut held, r#"{"token":"s3cret","id":7,"method":"engine.commands"}"#);
        assert_eq!(reply, json!({"id": 7, "ok": true, "result": {"ran": "engine.commands", "confined": false}}));
        // the connection that showed it keeps going without it
        assert_eq!(ask(&mut held, r#"{"id":8,"method":"doc.list"}"#)["ok"], json!(true));

        let mut stranger = TcpStream::connect(("127.0.0.1", server.port())).unwrap();
        let refused = ask(&mut stranger, r#"{"token":"guess","id":1,"method":"file.save"}"#);
        assert_eq!(refused["ok"], json!(false));
        assert!(queue.lock().unwrap().is_empty(), "nothing is queued before the token");
    }

    #[test]
    fn a_line_that_is_no_json_ends_the_connection_unrun() {
        let queue: Queue = Arc::new(Mutex::new(Vec::new()));
        let server = Server::start(0, "s3cret".into(), Arc::clone(&queue), Arc::new(|| {})).unwrap();
        let mut page = TcpStream::connect(("127.0.0.1", server.port())).unwrap();
        assert_eq!(ask(&mut page, "POST / HTTP/1.1")["error"], json!("bad JSON"));
        let mut rest = String::new();
        assert_eq!(BufReader::new(page).read_line(&mut rest).unwrap(), 0, "closed");
        assert!(queue.lock().unwrap().is_empty());
    }

    #[test]
    fn a_request_that_names_folders_runs_kept_to_them_and_one_whose_folders_do_not_read_never_runs() {
        let queue: Queue = Arc::new(Mutex::new(Vec::new()));
        let server = Server::start(0, "s3cret".into(), Arc::clone(&queue), answering(&queue)).unwrap();
        let mut host = TcpStream::connect(("127.0.0.1", server.port())).unwrap();
        let folder = std::env::temp_dir();
        let line = json!({"token": "s3cret", "id": 1, "method": "engine.execute", "roots": {"read": [folder], "write": [folder]}});
        assert_eq!(ask(&mut host, &line.to_string())["result"]["confined"], json!(true));
        let wrong = ask(&mut host, r#"{"id":2,"method":"engine.execute","roots":{"read":"everything"}}"#);
        assert_eq!(wrong["ok"], json!(false));
        assert!(queue.lock().unwrap().is_empty());
    }

    #[test]
    fn tokens_compare_whole() {
        assert!(tokens_match("abc", "abc"));
        assert!(!tokens_match("abd", "abc"));
        assert!(!tokens_match("ab", "abc"));
        assert!(!tokens_match("", ""));
    }
}
