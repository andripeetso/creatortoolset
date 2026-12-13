//! One editor that draws into a surface its host made: what eframe's window loop does for the desktop app, driven by the
//! host's events and frames instead.

use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use eframe::egui_wgpu::{RenderState, RendererOptions, ScreenDescriptor, WgpuConfiguration, WgpuSetup};
use eframe::wgpu;
use egui::{Event, ViewportId, vec2};
use filmcraft_engine::Session;
use filmcraft_ui_egui::FilmcraftApp;
use serde::Deserialize;
use serde_json::json;

use crate::input::{HostEvent, Translator};
use filmcraft::{control_server, host};

/// Cap each single `wait_timeout` slice so huge delays cannot overflow platform `timespec` limits.
const MAX_TIMER_WAIT: Duration = Duration::from_secs(3600);

struct TimerState {
    deadlines: BinaryHeap<Reverse<Instant>>,
    closed: bool,
}

/// Cloneable handle that schedules delayed repaints onto [`WakeTimer`]'s background thread.
#[derive(Clone)]
struct WakeHandle {
    shared: Arc<(Mutex<TimerState>, Condvar)>,
}

impl WakeHandle {
    /// Schedules a wake after `delay`. Overflowing delays (e.g. `Duration::MAX`) are ignored.
    fn schedule(&self, delay: Duration) {
        let Some(deadline) = Instant::now().checked_add(delay) else { return };
        let (lock, condvar) = &*self.shared;
        let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
        if state.closed {
            return;
        }
        let earlier = state.deadlines.peek().is_none_or(|&Reverse(earliest)| deadline < earliest);
        state.deadlines.push(Reverse(deadline));
        if earlier {
            condvar.notify_one();
        }
    }
}

/// Single reusable background timer-heap thread (`embed-wake`) that shuts down cleanly on drop.
struct WakeTimer {
    shared: Arc<(Mutex<TimerState>, Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl WakeTimer {
    fn new(wake: Arc<dyn Fn() + Send + Sync>) -> (Self, WakeHandle) {
        let shared = Arc::new((Mutex::new(TimerState { deadlines: BinaryHeap::new(), closed: false }), Condvar::new()));
        let bg = Arc::clone(&shared);
        let thread = std::thread::Builder::new().name("embed-wake".into()).spawn(move || run_wake_timer(bg, wake)).ok();
        let handle = WakeHandle { shared: Arc::clone(&shared) };
        (Self { shared, thread }, handle)
    }
}

impl Drop for WakeTimer {
    fn drop(&mut self) {
        let (lock, condvar) = &*self.shared;
        {
            let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
            state.closed = true;
            state.deadlines.clear();
        }
        condvar.notify_all();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn run_wake_timer(shared: Arc<(Mutex<TimerState>, Condvar)>, wake: Arc<dyn Fn() + Send + Sync>) {
    let (lock, condvar) = &*shared;
    let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
    loop {
        if state.closed {
            break;
        }
        let Some(&Reverse(next)) = state.deadlines.peek() else {
            state = condvar.wait(state).unwrap_or_else(PoisonError::into_inner);
            continue;
        };
        let now = Instant::now();
        if next > now {
            let wait = next.saturating_duration_since(now).min(MAX_TIMER_WAIT);
            (state, _) = condvar.wait_timeout(state, wait).unwrap_or_else(PoisonError::into_inner);
            continue;
        }
        while state.deadlines.peek().is_some_and(|&Reverse(d)| d <= now) {
            state.deadlines.pop();
        }
        drop(state);
        wake();
        state = lock.lock().unwrap_or_else(PoisonError::into_inner);
    }
}

/// `fc_embed_create`'s `config_json`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub width: f32,
    pub height: f32,
    pub scale: f32,
    pub control_port: Option<u16>,
    pub control_token: Option<String>,
    /// Where what the person set in the editor is kept (their keyboard shortcuts).
    pub data_dir: Option<PathBuf>,
}

/// A file dropped on the view: its path, read from the disk when asked.
#[derive(Debug)]
struct DroppedPath(PathBuf);

impl egui::DroppedFile for DroppedPath {
    fn path(&self) -> &Path {
        &self.0
    }

    fn bytes(&self) -> Result<Vec<u8>, String> {
        std::fs::read(&self.0).map_err(|e| e.to_string())
    }
}

/// The graphics setup the desktop app starts with (graphics.rs, its default mode).
pub fn wgpu_config() -> WgpuConfiguration {
    let mut config = WgpuConfiguration::default();
    if let WgpuSetup::CreateNew(create) = &mut config.wgpu_setup {
        // no draw is indirect, and the check's shader fails to compile on some Metal drivers
        create.instance_descriptor.flags = create.instance_descriptor.flags.difference(wgpu::InstanceFlags::VALIDATION_INDIRECT_CALL).with_env();
        let device_descriptor = create.device_descriptor.clone();
        create.device_descriptor = Arc::new(move |adapter| {
            let mut d = device_descriptor(adapter);
            d.required_features |= filmcraft_gpu::optional_features(adapter);
            d
        });
    }
    config
}

pub struct Editor {
    ctx: egui::Context,
    app: FilmcraftApp,
    frame: eframe::Frame,
    render: RenderState,
    surface: wgpu::Surface<'static>,
    /// The view's size in points and its pixels per point, as the host last said.
    size: egui::Vec2,
    scale: f32,
    /// The pixel size the surface is configured for; `None` when it must be configured again.
    configured: Option<(u32, u32)>,
    host_theme: Option<egui::Theme>,
    visible: bool,
    focused: bool,
    translator: Translator,
    events: Vec<Event>,
    hovered: Vec<egui::HoveredFile>,
    dropped: Vec<egui::DroppedFileHandle>,
    started: Instant,
    last_frame: Option<Instant>,
    /// A frame is running: what it asks for later is in its answer.
    in_frame: Arc<AtomicBool>,
    /// `!visible`, for the repaint callback on other threads.
    hidden: Arc<AtomicBool>,
    clipboard: Option<arboard::Clipboard>,
    /// Ends the control server with the editor, so a host can close one editor and start another.
    _control: Option<control_server::StopServer>,
    /// Stops and joins the reusable delayed-repaint timer thread when the editor closes.
    _wake_timer: WakeTimer,
}

impl Editor {
    /// Starts the editor as the desktop app starts for Creator Toolset, on `surface`. `wake` asks the host for a frame.
    pub fn new(
        config: &Config,
        wgpu: &WgpuConfiguration,
        instance: &wgpu::Instance,
        surface: wgpu::Surface<'static>,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let options = RendererOptions { msaa_samples: 1, ..RendererOptions::default() };
        let render = pollster::block_on(RenderState::create(wgpu, instance, Some(&surface), options)).map_err(|e| format!("no graphics device: {e}"))?;
        let ctx = egui::Context::default();
        filmcraft_ui_egui::crash::install(None);
        host::register_hardware_decoders();
        host::register_gpu_frame_renderer();
        // no OS windows of its own: a panel that floats does so inside the view
        filmcraft_ui_egui::framework::install_headless(&ctx);
        filmcraft_ui_egui::install_ime_reset_callbacks(&ctx);
        let waker: Arc<dyn Fn() + Send + Sync> = Arc::new(wake);
        let (wake_timer, wake_handle) = WakeTimer::new(Arc::clone(&waker));
        let ui_thread = std::thread::current().id();
        let in_frame = Arc::new(AtomicBool::new(false));
        let framing = Arc::clone(&in_frame);
        let hidden = Arc::new(AtomicBool::new(false));
        let hiding = Arc::clone(&hidden);
        ctx.set_request_repaint_callback(move |info| {
            let from_ui = std::thread::current().id() == ui_thread;
            // a hidden editor's own pass asking for the next: its answer (`after`) paces it instead;
            // external threads (control server, frame workers) always wake immediately
            if info.delay.is_zero() && !(from_ui && framing.load(Ordering::Relaxed) && hidden.load(Ordering::Relaxed)) {
                waker();
                return;
            }
            // asked inside a frame on the UI thread: that frame's answer tells the host when (`after`)
            if from_ui && framing.load(Ordering::Relaxed) {
                return;
            }
            wake_handle.schedule(info.delay);
        });

        let mut app = FilmcraftApp::new(Session::default());
        app.set_startup_update_check(false);
        app.disable_updates();
        app.creator.enabled = true;
        app.creator.embedded = true;
        app.session.prefs.appearance.animations = false;
        // their own keys first: the Creator Toolset set is only where they never chose or changed one
        if let Some(dir) = &config.data_dir {
            app.session.shortcuts.set_dir(dir);
        }
        app.session.shortcuts.start_with(filmcraft_engine::shortcuts::CREATOR_PRESET);
        if let Some(workspace) = filmcraft_ui_egui::dock::find(&app.workspaces, "Creator Toolset") {
            app.set_workspace(&workspace);
        }
        app.dialog = None;
        if std::env::var_os("FILMCRAFT_CPU_COMPOSITE").is_none() {
            app.set_wgpu(render.clone());
        }
        host::attach_audio_devices(&mut app);
        host::install_hooks(&mut app);
        let mut control = None;
        if let (Some(port), Some(token)) = (config.control_port, config.control_token.clone()) {
            let (rx, ready, disabled, stop) = control_server::start_stoppable(port, ctx.clone(), Some(token));
            if let Some(why) = disabled {
                return Err(why.reason());
            }
            app = app.with_control(rx);
            ready.store(true, Ordering::Relaxed);
            control = Some(stop);
        }
        let mut editor = Self {
            ctx,
            app,
            frame: eframe::Frame::_new_kittest(),
            render,
            surface,
            size: vec2(config.width, config.height),
            scale: config.scale.max(0.5),
            configured: None,
            host_theme: None,
            visible: true,
            focused: false,
            translator: Translator::default(),
            events: Vec::new(),
            hovered: Vec::new(),
            dropped: Vec::new(),
            started: Instant::now(),
            last_frame: None,
            in_frame,
            hidden: hiding,
            clipboard: arboard::Clipboard::new().ok(),
            _control: control,
            _wake_timer: wake_timer,
        };
        editor.configure();
        Ok(editor)
    }

    fn pixels(&self) -> (u32, u32) {
        let side = |points: f32| (points * self.scale).round().max(0.0) as u32;
        (side(self.size.x), side(self.size.y))
    }

    fn configure(&mut self) {
        let (w, h) = self.pixels();
        if w == 0 || h == 0 {
            return;
        }
        let Some(mut config) = self.surface.get_default_config(&self.render.adapter, w, h) else { return };
        config.format = self.render.target_format;
        config.view_formats = vec![self.render.target_format];
        config.present_mode = wgpu::PresentMode::AutoVsync;
        self.surface.configure(&self.render.device, &config);
        self.configured = Some((w, h));
    }

    /// Takes one of the host's events in; the next frame acts on it.
    pub fn event(&mut self, event: &HostEvent) {
        let zoom = self.ctx.zoom_factor();
        let clipboard = &mut self.clipboard;
        if let Some(events) = self.translator.events(event, zoom, || clipboard.as_mut()?.get_text().ok()) {
            self.events.extend(events);
            return;
        }
        match event {
            HostEvent::Theme { dark, system, accent } => {
                self.host_theme = Some(if *dark { egui::Theme::Dark } else { egui::Theme::Light });
                let a = &mut self.app.session.prefs.appearance;
                a.appearance_mode = if *system {
                    "auto"
                } else if *dark {
                    "dark"
                } else {
                    "light"
                }
                .into();
                a.sync_color_theme();
                if let Some([r, g, b]) = accent {
                    a.highlight_color = format!("#{r:02x}{g:02x}{b:02x}");
                }
            }
            HostEvent::Resize { w, h, scale } => {
                self.size = vec2(*w, *h);
                self.scale = scale.max(0.5);
                self.configured = None;
            }
            HostEvent::Visible { on } => {
                self.visible = *on;
                self.hidden.store(!on, Ordering::Relaxed);
                // nobody can see or stop a hidden editor: its sound would go on over the rest of the app
                if !on {
                    self.app.stop();
                    self.app.stop_source();
                }
            }
            HostEvent::Focus { on } => {
                self.focused = *on;
                self.events.push(Event::WindowFocused(*on));
                // a click in the page never reaches the editor: a menu left open would stay open under it
                if !on {
                    egui::Popup::close_all(&self.ctx);
                }
            }
            HostEvent::Files { phase, paths, x, y } => {
                self.hovered.clear();
                let at = Event::PointerMoved(egui::pos2(x / zoom, y / zoom));
                match phase.as_str() {
                    "hover" => {
                        self.events.push(at);
                        self.hovered = paths.iter().map(|p| egui::HoveredFile { path: Some(p.into()), ..Default::default() }).collect();
                    }
                    "drop" => {
                        self.events.push(at);
                        self.dropped.extend(paths.iter().map(|p| Arc::new(DroppedPath(p.into())) as egui::DroppedFileHandle));
                    }
                    // the drag left: the pointer went with it
                    _ => self.events.push(Event::PointerGone),
                }
            }
            _ => {}
        }
    }

    fn theme_choice(&self) -> Option<&'static str> {
        self.host_theme?;
        match self.app.session.prefs.appearance.appearance_mode.as_str() {
            "auto" => Some("system"),
            "dark" => Some("dark"),
            "light" => Some("light"),
            _ => None,
        }
    }

    /// Runs one frame and draws it when the view shows. What the host does next, as the header's JSON.
    pub fn run_frame(&mut self) -> String {
        use eframe::App as _;
        let now = Instant::now();
        let pixels_per_point = self.scale * self.ctx.zoom_factor();
        let (w, h) = self.pixels();
        let screen = egui::Rect::from_min_size(egui::Pos2::ZERO, vec2(w as f32, h as f32) / pixels_per_point);
        let mut raw = egui::RawInput {
            system_theme: self.host_theme,
            screen_rect: Some(screen),
            max_texture_side: Some(self.render.device.limits().max_texture_dimension_2d as usize),
            time: Some(self.started.elapsed().as_secs_f64()),
            predicted_dt: self.last_frame.map_or(1.0 / 60.0, |last| (now - last).as_secs_f32().clamp(1.0 / 240.0, 0.1)),
            events: self.translator.take_events(&mut self.events),
            hovered_files: self.hovered.clone(),
            dropped_files: std::mem::take(&mut self.dropped),
            focused: self.focused,
            ..Default::default()
        };
        let info = raw.viewports.entry(ViewportId::ROOT).or_default();
        info.native_pixels_per_point = Some(self.scale);
        info.inner_rect = Some(screen);
        info.focused = Some(self.focused);
        self.last_frame = Some(now);

        // Only choices made in the editor go back to the page. A host change has already been applied.
        let previous_mode = self.theme_choice();
        self.app.raw_input_hook(&self.ctx, &mut raw);
        let (app, frame) = (&mut self.app, &mut self.frame);
        self.in_frame.store(true, Ordering::Relaxed);
        let mut output = self.ctx.run_ui(raw, |ui| {
            app.logic(ui.ctx(), frame);
            app.ui(ui, frame);
        });
        self.in_frame.store(false, Ordering::Relaxed);
        self.platform(&mut output.platform_output);
        if self.visible && w > 0 && h > 0 {
            let shapes = std::mem::take(&mut output.shapes);
            let primitives = self.ctx.tessellate(shapes, output.pixels_per_point);
            self.paint(&primitives, &mut output.textures_delta, output.pixels_per_point);
        } else {
            // the textures still change while nothing shows
            self.textures(&mut output.textures_delta);
            self.render.queue.submit([]);
            self.free(&mut output.textures_delta);
        }
        let mut delay = output.viewport_output.get(&ViewportId::ROOT).map_or(Duration::MAX, |v| v.repaint_delay);
        if self.translator.scroll_open() {
            delay = Duration::ZERO;
        }
        if !self.visible {
            // nothing shows: at most one pass a second for its own work; a host request or a finished job still
            // wakes it at once (the repaint callback outside a frame)
            delay = delay.max(Duration::from_secs(1));
        }
        let after = if delay > Duration::from_secs(3600) { -1 } else { delay.as_millis() as i64 };
        let zoom = self.ctx.zoom_factor();
        let ime = output.platform_output.ime.as_ref().map(|ime| {
            let r = ime.cursor_rect;
            json!({"x": r.min.x * zoom, "y": r.min.y * zoom, "w": r.width() * zoom, "h": r.height() * zoom})
        });
        let mut reply = json!({"after": after, "cursor": cursor(output.platform_output.cursor_icon), "ime": ime});
        let choice = self.theme_choice();
        if choice != previous_mode {
            reply["themeChoice"] = json!(choice);
        }
        reply.to_string()
    }

    /// What egui asks of the system: the clipboard and links.
    fn platform(&mut self, output: &mut egui::PlatformOutput) {
        for command in output.commands.drain(..) {
            match command {
                egui::OutputCommand::CopyText(text) => {
                    if let Some(clipboard) = &mut self.clipboard
                        && let Err(e) = clipboard.set_text(text)
                    {
                        log::warn!("could not copy to the clipboard: {e}");
                    }
                }
                egui::OutputCommand::OpenUrl(open) => {
                    if let Err(e) = open::that_detached(&open.url) {
                        log::warn!("could not open {}: {e}", open.url);
                    }
                }
                _ => {}
            }
        }
    }

    fn textures(&mut self, delta: &mut egui::TexturesDelta) {
        let mut renderer = self.render.renderer.write();
        for (id, images) in delta.set.drain() {
            for image in &images {
                renderer.update_texture(&self.render.device, &self.render.queue, id, image);
            }
        }
    }

    /// After the frame's commands are submitted: a texture may be in them.
    fn free(&mut self, delta: &mut egui::TexturesDelta) {
        let mut renderer = self.render.renderer.write();
        for id in delta.free.drain() {
            renderer.free_texture(&id);
        }
    }

    /// Draws the frame's shapes to the surface, as egui-wgpu's painter does for a window.
    fn paint(&mut self, primitives: &[egui::ClippedPrimitive], delta: &mut egui::TexturesDelta, pixels_per_point: f32) {
        let size = self.pixels();
        if self.configured != Some(size) {
            self.configure();
        }
        self.textures(delta);
        let mut encoder = self.render.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("embed") });
        let descriptor = ScreenDescriptor { size_in_pixels: [size.0, size.1], pixels_per_point };
        let user = self.render.renderer.write().update_buffers(&self.render.device, &self.render.queue, &mut encoder, primitives, &descriptor);
        let target = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(target) => Some(target),
            wgpu::CurrentSurfaceTexture::Suboptimal(target) => {
                self.configured = None;
                Some(target)
            }
            other => {
                // the layer changed under the surface (a resize, another display): configure again and draw the next frame
                log::debug!("no surface texture: {other:?}");
                self.configured = None;
                self.ctx.request_repaint();
                None
            }
        };
        if let Some(target) = &target {
            let view = target.texture.create_view(&wgpu::TextureViewDescriptor::default());
            let pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("embed"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
                    depth_slice: None,
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            self.render.renderer.read().render(&mut pass.forget_lifetime(), primitives, &descriptor);
        }
        // always submitted, so the buffers written above never pile up
        self.render.queue.submit(user.into_iter().chain([encoder.finish()]));
        self.free(delta);
        if let Some(target) = target {
            self.render.queue.present(target);
        }
    }

    /// The host is closing: what the desktop app does on exit.
    pub fn close(&mut self) {
        use eframe::App as _;
        self.app.on_exit();
    }
}

/// The cursor's name in the header.
fn cursor(icon: egui::CursorIcon) -> &'static str {
    use egui::CursorIcon as C;
    match icon {
        C::None => "none",
        C::PointingHand => "pointer",
        C::Text | C::VerticalText => "text",
        C::Crosshair | C::Cell => "crosshair",
        C::Grab => "grab",
        C::Grabbing => "grabbing",
        C::NotAllowed | C::NoDrop => "not-allowed",
        C::ResizeHorizontal | C::ResizeEast | C::ResizeWest | C::ResizeColumn => "ew-resize",
        C::ResizeVertical | C::ResizeNorth | C::ResizeSouth | C::ResizeRow => "ns-resize",
        C::Move | C::AllScroll => "move",
        C::Wait | C::Progress => "wait",
        _ => "default",
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex, mpsc};
    use std::thread::ThreadId;
    use std::time::{Duration, Instant};

    use super::WakeTimer;

    #[test]
    fn earlier_deadline_preempts_later_deadline_in_order() {
        let (tx, rx) = mpsc::channel();
        let (_timer, handle) = WakeTimer::new(Arc::new(move || {
            let _ = tx.send(Instant::now());
        }));
        let start = Instant::now();
        // Schedule the later deadline first, then a much earlier deadline.
        handle.schedule(Duration::from_millis(120));
        handle.schedule(Duration::from_millis(20));

        let first = rx.recv_timeout(Duration::from_secs(2)).expect("first wake");
        let second = rx.recv_timeout(Duration::from_secs(2)).expect("second wake");
        assert!(first >= start + Duration::from_millis(15), "first fired too early: {:?}", first - start);
        assert!(first < start + Duration::from_millis(95), "earlier deadline must preempt later one: {:?}", first - start);
        assert!(second >= start + Duration::from_millis(105), "second fired too early: {:?}", second - start);
        assert!(second > first, "deadlines fire in chronological order");
    }

    #[test]
    fn repeated_delayed_requests_reuse_single_background_thread() {
        let threads: Arc<Mutex<HashSet<ThreadId>>> = Arc::default();
        let seen = Arc::clone(&threads);
        let (tx, rx) = mpsc::channel();
        let (_timer, handle) = WakeTimer::new(Arc::new(move || {
            seen.lock().unwrap().insert(std::thread::current().id());
            let _ = tx.send(());
        }));
        let caller = std::thread::current().id();
        for _ in 0..8 {
            handle.schedule(Duration::from_millis(5));
            rx.recv_timeout(Duration::from_secs(2)).expect("wake");
        }
        let ids = threads.lock().unwrap();
        assert_eq!(ids.len(), 1, "all delayed wakes must run on one reusable background thread");
        assert!(!ids.contains(&caller), "wakes run on the background timer thread, not the caller");
    }

    #[test]
    fn drop_cancels_pending_timers_and_joins_promptly() {
        let count = Arc::new(AtomicUsize::new(0));
        let hits = Arc::clone(&count);
        let (timer, handle) = WakeTimer::new(Arc::new(move || {
            hits.fetch_add(1, Ordering::SeqCst);
        }));
        handle.schedule(Duration::from_secs(60));
        handle.schedule(Duration::MAX);

        let drop_start = Instant::now();
        drop(timer);
        assert!(drop_start.elapsed() < Duration::from_millis(500), "drop must wake and join immediately");
        assert_eq!(count.load(Ordering::SeqCst), 0, "cancelled future timers must not fire");

        // Scheduling through a cloned handle after drop is a safe no-op.
        handle.schedule(Duration::ZERO);
        std::thread::sleep(Duration::from_millis(15));
        assert_eq!(count.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn reentrant_schedule_from_wake_callback_does_not_deadlock() {
        let count = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = mpsc::channel();
        let slot: Arc<Mutex<Option<super::WakeHandle>>> = Arc::default();
        let slot_cb = Arc::clone(&slot);
        let hits = Arc::clone(&count);
        let (_timer, handle) = WakeTimer::new(Arc::new(move || {
            let n = hits.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1
                && let Some(h) = slot_cb.lock().unwrap().as_ref()
            {
                h.schedule(Duration::from_millis(10));
            } else {
                let _ = tx.send(n);
            }
        }));
        *slot.lock().unwrap() = Some(handle.clone());
        handle.schedule(Duration::from_millis(5));
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).expect("second wake"), 2);
    }
}
