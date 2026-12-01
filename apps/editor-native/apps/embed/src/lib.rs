//! The editor as a library that draws in another app's window. `include/filmcraft_embed.h` describes the six C entry
//! points in [`ffi`], the only module with `unsafe`; the rest is the desktop app's own start-up on a surface the host
//! made.

mod editor;
#[doc(hidden)]
pub mod input;

/// `log` records of the editor's own crates at info, the others' at warn, on standard error: the host's log.
struct StderrLog;

impl log::Log for StderrLog {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= if metadata.target().starts_with("filmcraft") { log::Level::Info } else { log::Level::Warn }
    }

    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            eprintln!("[editor] {} {}", record.level(), record.args());
        }
    }

    fn flush(&self) {}
}

static LOG: StderrLog = StderrLog;

#[allow(unsafe_code, reason = "the C entry points")]
mod ffi {
    use std::cell::RefCell;
    use std::ffi::{CStr, CString, c_char, c_void};
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::sync::{Arc, Mutex, PoisonError};

    use eframe::wgpu;

    use crate::editor::{self, Config, Editor};
    use crate::input::HostEvent;

    type Wake = Arc<Mutex<Option<(extern "C" fn(*mut c_void), usize)>>>;

    /// What `fc_embed_create` returns. Only the main thread touches it; `wake` is the one part other threads read.
    pub struct Handle {
        editor: RefCell<Editor>,
        /// Events that came while a frame was running: a file dialog runs the host's loop inside the frame.
        waiting: RefCell<Vec<HostEvent>>,
        wake: Wake,
        result: RefCell<CString>,
    }

    static LAST_ERROR: Mutex<Option<CString>> = Mutex::new(None);

    fn c_string(text: &str) -> CString {
        CString::new(text.replace('\0', " ")).unwrap_or_default()
    }

    /// The text of a C string the host passed; `None` when it is null or not UTF-8.
    fn text<'a>(pointer: *const c_char) -> Option<&'a str> {
        if pointer.is_null() {
            return None;
        }
        // SAFETY: the header's contract: a non-null argument is a NUL-terminated string that lives through the call.
        unsafe { CStr::from_ptr(pointer) }.to_str().ok()
    }

    fn create(layer: *mut c_void, config_json: *const c_char) -> Result<Handle, String> {
        if layer.is_null() {
            return Err("no layer to draw in".into());
        }
        let config: Config =
            serde_json::from_str(text(config_json).ok_or("no configuration")?).map_err(|e| format!("the configuration does not parse: {e}"))?;
        if log::set_logger(&crate::LOG).is_ok() {
            log::set_max_level(log::LevelFilter::Info);
        }
        let wgpu = editor::wgpu_config();
        let instance = pollster::block_on(wgpu.wgpu_setup.new_instance());
        // SAFETY: the header's contract: `layer` is a CAMetalLayer the host keeps alive until fc_embed_destroy, which
        // drops the surface.
        let surface = unsafe { instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(layer)) }
            .map_err(|e| format!("no surface on the layer: {e}"))?;
        let wake: Wake = Arc::default();
        let slot = Arc::clone(&wake);
        let editor = Editor::new(&config, &wgpu, &instance, surface, move || {
            let guard = slot.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some((call, user)) = *guard {
                call(user as *mut c_void);
            }
        })?;
        Ok(Handle { editor: RefCell::new(editor), waiting: RefCell::default(), wake, result: RefCell::default() })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn fc_embed_create(metal_layer: *mut c_void, config_json: *const c_char) -> *mut Handle {
        let made = catch_unwind(AssertUnwindSafe(|| create(metal_layer, config_json))).unwrap_or_else(|_| Err("the editor failed while starting".into()));
        match made {
            Ok(handle) => Box::into_raw(Box::new(handle)),
            Err(why) => {
                log::error!("{why}");
                *LAST_ERROR.lock().unwrap_or_else(PoisonError::into_inner) = Some(c_string(&why));
                std::ptr::null_mut()
            }
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn fc_embed_last_error() -> *const c_char {
        LAST_ERROR.lock().unwrap_or_else(PoisonError::into_inner).as_ref().map_or(c"".as_ptr(), |e| e.as_ptr())
    }

    /// The handle behind a pointer `fc_embed_create` returned.
    fn handle<'a>(pointer: *mut Handle) -> Option<&'a Handle> {
        // SAFETY: the header's contract: the pointer is null or one fc_embed_create returned and fc_embed_destroy has
        // not taken, used on the main thread only.
        unsafe { pointer.as_ref() }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn fc_embed_destroy(editor: *mut Handle) {
        if editor.is_null() {
            return;
        }
        // SAFETY: the header's contract: `editor` came from fc_embed_create and is not used after this call.
        let handle = unsafe { Box::from_raw(editor) };
        *handle.wake.lock().unwrap_or_else(PoisonError::into_inner) = None;
        let _ = catch_unwind(AssertUnwindSafe(|| {
            handle.editor.borrow_mut().close();
            drop(handle);
        }));
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn fc_embed_event(editor: *mut Handle, event_json: *const c_char) {
        let (Some(handle), Some(json)) = (handle(editor), text(event_json)) else { return };
        let event: HostEvent = match serde_json::from_str(json) {
            Ok(event) => event,
            Err(e) => return log::warn!("an event that does not parse: {e}"),
        };
        let _ = catch_unwind(AssertUnwindSafe(|| match handle.editor.try_borrow_mut() {
            Ok(mut editor) => editor.event(&event),
            Err(_) => handle.waiting.borrow_mut().push(event),
        }));
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn fc_embed_frame(editor: *mut Handle) -> *const c_char {
        let Some(handle) = handle(editor) else { return c"{}".as_ptr() };
        // a frame asked for inside a frame (the host's loop runs under a file dialog) gets the last answer again
        if let Ok(mut editor) = handle.editor.try_borrow_mut() {
            let ran = catch_unwind(AssertUnwindSafe(|| {
                for event in handle.waiting.take() {
                    editor.event(&event);
                }
                editor.run_frame()
            }));
            let json = ran.unwrap_or_else(|_| r#"{"after":-1,"cursor":"default","ime":null}"#.into());
            *handle.result.borrow_mut() = c_string(&json);
        }
        handle.result.borrow().as_ptr()
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn fc_embed_set_wake(editor: *mut Handle, wake: Option<extern "C" fn(*mut c_void)>, user: *mut c_void) {
        let Some(handle) = handle(editor) else { return };
        *handle.wake.lock().unwrap_or_else(PoisonError::into_inner) = wake.map(|call| (call, user as usize));
    }
}
