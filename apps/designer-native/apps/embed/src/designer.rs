//! One Designer that draws into a surface its host made: what eframe's window loop does for FigCraft's desktop app,
//! driven by the host's events and frames instead.

use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use eframe::egui_wgpu::capture::CaptureState;
use eframe::egui_wgpu::{RenderState, RendererOptions, ScreenDescriptor, WgpuConfiguration, WgpuSetup};
use eframe::wgpu;
use egui::{Event, ViewportId, vec2};
use figcraft_engine::Session;
use figcraft_ui_egui::{FigApp, Services as _, TitleBar, windows};
use serde::Deserialize;
use serde_json::json;

use crate::control;
use crate::host::Host;
use crate::input::{HostEvent, Translator};
use crate::video_controls::VideoControls;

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

/// `dg_embed_create`'s `config_json`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub width: f32,
    pub height: f32,
    pub scale: f32,
    pub control_port: Option<u16>,
    pub control_token: Option<String>,
    /// Where what the person set in the Designer is kept (their preferences and keyboard shortcuts).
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

/// One drop of files, each as the Designer takes it, where in the view it was let go, and the document in front then.
type Readied = (egui::Pos2, Vec<PathBuf>, Option<u64>);

/// The graphics setup: the system's own, without the one check whose shader fails to compile on some Metal drivers
/// (no draw here is indirect).
pub fn wgpu_config() -> WgpuConfiguration {
    let mut config = WgpuConfiguration::default();
    if let WgpuSetup::CreateNew(create) = &mut config.wgpu_setup {
        create.instance_descriptor.flags = create.instance_descriptor.flags.difference(wgpu::InstanceFlags::VALIDATION_INDIRECT_CALL).with_env();
    }
    config
}

pub struct Designer {
    ctx: egui::Context,
    fig: FigApp,
    video_controls: VideoControls,
    exports: crate::frame_export::FrameExport,
    motion: crate::motion::Panel,
    render: RenderState,
    surface: wgpu::Surface<'static>,
    /// The view's size in points and its pixels per point, as the host last said.
    size: egui::Vec2,
    scale: f32,
    /// The pixel size the surface is configured for; `None` when it must be configured again.
    configured: Option<(u32, u32)>,
    /// The app resolves System too. Its choice stays in force while a request from the toolbar goes back to it.
    host_theme: Option<(&'static str, egui::Theme)>,
    visible: bool,
    focused: bool,
    translator: Translator,
    events: Vec<Event>,
    hovered: Vec<egui::HoveredFile>,
    dropped: Vec<egui::DroppedFileHandle>,
    /// Dropped movies, copied as the Designer plays them on a thread of their own (video.rs): let go in the next frame.
    readied: Arc<Mutex<Vec<Readied>>>,
    started: Instant,
    last_frame: Option<Instant>,
    /// A frame is running: what it asks for later is in its answer.
    in_frame: Arc<AtomicBool>,
    /// `!visible`, for the repaint callback on other threads.
    hidden: Arc<AtomicBool>,
    clipboard: Option<arboard::Clipboard>,
    /// What the control server read, for the next frame.
    requests: control::Queue,
    /// Ends the control server with the Designer, so a host can close one and start another.
    _control: Option<control::Server>,
    /// Stops and joins the reusable delayed-repaint timer thread when the Designer closes.
    _wake_timer: WakeTimer,
    /// Where a frame is drawn for a screenshot (the control channel's `ui.screenshot`); made at the first one.
    capture: Option<CaptureState>,
}

impl Designer {
    /// Starts FigCraft's app as its desktop app starts, with no document and no window of its own, on `surface`.
    /// `wake` asks the host for a frame.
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
        // no OS windows of its own: a panel that floats does so inside the view
        figcraft_ui_egui::framework::install_headless(&ctx);
        let waker: control::Wake = Arc::new(wake);
        let (wake_timer, wake_handle) = WakeTimer::new(Arc::clone(&waker));
        let ui_thread = std::thread::current().id();
        let in_frame = Arc::new(AtomicBool::new(false));
        let framing = Arc::clone(&in_frame);
        let hidden = Arc::new(AtomicBool::new(false));
        let hiding = Arc::clone(&hidden);
        let repaint = Arc::clone(&waker);
        ctx.set_request_repaint_callback(move |info| {
            let from_ui = std::thread::current().id() == ui_thread;
            // a hidden Designer's own pass asking for the next: its answer (`after`) paces it instead;
            // other threads (the control server, the font scan, render workers) always wake at once
            if info.delay.is_zero() && !(from_ui && framing.load(Ordering::Relaxed) && hidden.load(Ordering::Relaxed)) {
                repaint();
                return;
            }
            // asked inside a frame on the UI thread: that frame's answer tells the host when (`after`)
            if from_ui && framing.load(Ordering::Relaxed) {
                return;
            }
            wake_handle.schedule(info.delay);
        });

        // the fonts on this computer: indexed off the UI thread, then text is laid out again with them
        let fonts_ready = Arc::clone(&waker);
        std::thread::spawn(move || {
            figcraft_text::scan_system_fonts();
            fonts_ready();
        });
        crate::video::sweep();
        let mut host = Host::new(config.data_dir.clone());
        host.set_egui_context(&ctx);
        let mut session = Session::empty();
        let first_run = match host.prefs() {
            Some(prefs) => {
                session.prefs = prefs;
                false
            }
            None => true,
        };
        if first_run {
            // nothing was ever signed as the default name on this computer
            session.prefs.was_default_name = false;
        }
        figcraft_engine::keymap::set_custom(&session.prefs.shortcuts);
        figcraft_ui_egui::i18n::set(&session.prefs.language, None);
        let mut fig = FigApp::new(session, Box::new(host));
        // the host app updates itself, and the Designer with it
        fig.disable_updates();
        // the host draws the window: no title bar, no room left for its buttons
        fig.ui.title_bar = TitleBar::Native;
        let requests: control::Queue = Arc::default();
        let mut server = None;
        if let (Some(port), Some(token)) = (config.control_port, config.control_token.clone()) {
            let started = control::Server::start(port, token, Arc::clone(&requests), Arc::clone(&waker));
            server = Some(started.map_err(|e| format!("the control server could not start on port {port}: {e}"))?);
        }
        let mut designer = Self {
            ctx,
            fig,
            video_controls: VideoControls::default(),
            exports: crate::frame_export::FrameExport::default(),
            motion: crate::motion::Panel::default(),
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
            readied: Arc::default(),
            started: Instant::now(),
            last_frame: None,
            in_frame,
            hidden: hiding,
            clipboard: arboard::Clipboard::new().ok(),
            requests,
            _control: server,
            _wake_timer: wake_timer,
            capture: None,
        };
        designer.configure();
        Ok(designer)
    }

    /// The document in front, by the id the engine keeps for it while it is open.
    fn front(&self) -> Option<u64> {
        self.fig.session.ds().ok().map(|document| document.uid)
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
            HostEvent::Resize { w, h, scale } => {
                self.size = vec2(*w, *h);
                self.scale = scale.max(0.5);
                self.configured = None;
            }
            HostEvent::Theme { dark, system } => {
                let (choice, color) = if *dark { ("dark", egui::Theme::Dark) } else { ("light", egui::Theme::Light) };
                self.host_theme = Some((if *system { "system" } else { choice }, color));
            }
            HostEvent::Visible { on } => {
                self.visible = *on;
                self.hidden.store(!on, Ordering::Relaxed);
                if !on {
                    self.video_controls.stop();
                }
            }
            HostEvent::Focus { on } => {
                self.focused = *on;
                self.events.push(Event::WindowFocused(*on));
                // a click in the page never reaches the Designer: a menu left open would stay open under it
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
                    "drop" if paths.iter().any(|path| crate::video::is_movie(Path::new(path))) => {
                        // a phone's movie is copied as the Designer plays it first: seconds, so not in this frame
                        self.fig.toast("Preparing the video…");
                        let (readied, ctx, paths) = (Arc::clone(&self.readied), self.ctx.clone(), paths.clone());
                        let (at, onto) = (egui::pos2(x / zoom, y / zoom), self.front());
                        std::thread::spawn(move || {
                            let copies = paths.iter().map(|path| crate::video::playable(Path::new(path))).collect();
                            readied.lock().unwrap_or_else(PoisonError::into_inner).push((at, copies, onto));
                            ctx.request_repaint();
                        });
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

    /// Runs one frame and draws it when the view shows. What the host does next, as the header's JSON.
    pub fn run_frame(&mut self) -> String {
        // Apply the latest appearance before layout, even after a long pause between frames.
        // A theme command from the editor itself requests an app-wide change at the end of this frame.
        let mut host_theme = self.host_theme.map(|(choice, _)| choice);
        if let Some(theme) = host_theme
            && self.fig.session.prefs.theme != theme
        {
            let command = match theme {
                "system" => "view.themeSystem",
                "dark" => "view.themeDark",
                _ => "view.themeLight",
            };
            if let Err(error) = self.fig.session.execute(command, &json!({})) {
                log::warn!("Could not apply the app theme: {error}");
                host_theme = None; // retry next frame without reporting the stale preference as a click
            }
        }
        for (at, copies, onto) in std::mem::take(&mut *self.readied.lock().unwrap_or_else(PoisonError::into_inner)) {
            // another design was opened while the movie was copied: it was not dropped on that one
            if self.front() != onto {
                self.fig.toast("The video was not added: another document is open now.");
                continue;
            }
            self.events.push(Event::PointerMoved(at));
            self.dropped.extend(copies.into_iter().map(|path| Arc::new(DroppedPath(path)) as egui::DroppedFileHandle));
        }
        let now = Instant::now();
        let pixels_per_point = self.scale * self.ctx.zoom_factor();
        let (w, h) = self.pixels();
        let screen = egui::Rect::from_min_size(egui::Pos2::ZERO, vec2(w as f32, h as f32) / pixels_per_point);
        let mut raw = egui::RawInput {
            system_theme: self.host_theme.map(|(_, color)| color),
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
        // FigCraft's control channel asks whether its window shows before it waits for a drawn frame
        info.minimized = Some(false);
        info.occluded = Some(!self.visible);
        self.last_frame = Some(now);

        // what FigCraft's desktop app does around each frame (its `raw_input_hook`, `logic` and `ui`)
        self.fig.before_input(&self.ctx);
        raw.events.extend(windows::take_input(&mut self.fig, ViewportId::ROOT));
        let (fig, requests, videos, exports) = (&mut self.fig, &self.requests, &mut self.video_controls, &mut self.exports);
        self.in_frame.store(true, Ordering::Relaxed);
        let mut output = self.ctx.run_ui(raw, |ui| {
            let ctx = ui.ctx().clone();
            let before = fig.session.journal.len();
            control::drain(requests, &mut fig.control_queue);
            crate::motion::requests(&mut fig.session, &mut fig.control_queue, requests, &ctx);
            windows::guard(fig, &ctx, |fig| fig.background_tick(&ctx));
            fig.close_path(&ctx);
            windows::guard(fig, &ctx, |fig| {
                videos.before_ui(&ctx);
                fig.ui(ui);
                if let Err(error) = crate::video_audio::remember_mutes(&mut fig.session, before) {
                    fig.toast(error.to_string());
                }
                videos.show(fig, ui);
                exports.show(fig, ui);
                self.motion.show(fig, ui);
            });
        });
        self.in_frame.store(false, Ordering::Relaxed);
        videos.composite(&self.ctx, &mut output.shapes);
        self.platform(&mut output.platform_output);
        let screenshots = self.viewport_commands(&mut output);
        // a screenshot is drawn whether the view shows or not
        if (self.visible || !screenshots.is_empty()) && w > 0 && h > 0 {
            let shapes = std::mem::take(&mut output.shapes);
            let primitives = self.ctx.tessellate(shapes, output.pixels_per_point);
            self.paint(&primitives, &mut output.textures_delta, output.pixels_per_point, screenshots);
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
        if let Ok(ds) = self.fig.session.ds()
            && let Some(summary) = self.exports.summary.for_design(ds)
        {
            reply["designerExport"] = summary;
        }
        if host_theme.is_some_and(|theme| self.fig.session.prefs.theme != theme) {
            reply["themeChoice"] = json!(self.fig.session.prefs.theme);
        }
        reply.to_string()
    }

    /// What the frame asks of its window, which here is the host's view: the screenshots it wants (returned, for
    /// `paint`) and the clipboard moves a menu asked for, which come back as the next frame's events, as a key would.
    fn viewport_commands(&mut self, output: &mut egui::FullOutput) -> Vec<egui::ScreenshotCallback> {
        let mut screenshots = Vec::new();
        let Some(viewport) = output.viewport_output.get_mut(&ViewportId::ROOT) else { return screenshots };
        for command in viewport.commands.drain(..) {
            match command {
                egui::ViewportCommand::Screenshot(callback) => screenshots.push(callback),
                egui::ViewportCommand::RequestCopy => self.events.push(Event::Copy),
                egui::ViewportCommand::RequestCut => self.events.push(Event::Cut),
                egui::ViewportCommand::RequestPaste => {
                    if let Some(text) = self.clipboard.as_mut().and_then(|clipboard| clipboard.get_text().ok()) {
                        self.events.push(Event::Paste(text));
                    }
                }
                // the window is the host's: its title, size and place are not the Designer's to change
                _ => {}
            }
        }
        if !self.events.is_empty() {
            self.ctx.request_repaint();
        }
        screenshots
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

    /// Draws the frame's shapes to the surface, as egui-wgpu's painter does for a window. With `screenshots` the frame
    /// is drawn to a texture of its own first and read back from it, so a view that does not show is pictured too.
    fn paint(
        &mut self,
        primitives: &[egui::ClippedPrimitive],
        delta: &mut egui::TexturesDelta,
        pixels_per_point: f32,
        screenshots: Vec<egui::ScreenshotCallback>,
    ) {
        let size = self.pixels();
        if self.configured != Some(size) {
            self.configure();
        }
        self.textures(delta);
        let mut encoder = self.render.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("embed") });
        let descriptor = ScreenDescriptor { size_in_pixels: [size.0, size.1], pixels_per_point };
        let user = self.render.renderer.write().update_buffers(&self.render.device, &self.render.queue, &mut encoder, primitives, &descriptor);
        // a view that does not show is given no frame to present to
        let target = match self.visible.then(|| self.surface.get_current_texture()) {
            None => None,
            Some(wgpu::CurrentSurfaceTexture::Success(target)) => Some(target),
            Some(wgpu::CurrentSurfaceTexture::Suboptimal(target)) => {
                self.configured = None;
                Some(target)
            }
            Some(other) => {
                // the layer changed under the surface (a resize, another display): configure again and draw the next frame
                log::debug!("no surface texture: {other:?}");
                self.configured = None;
                self.ctx.request_repaint();
                None
            }
        };
        let capturing = !screenshots.is_empty();
        if capturing {
            // the frame it would have presented decides the size, when there is one
            let extent = target.as_ref().map_or(wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 }, |t| t.texture.size());
            let format = self.render.target_format;
            self.capture.get_or_insert_with(|| CaptureState::new(&self.render.device, extent, format)).update(&self.render.device, extent);
        }
        let view = match (&self.capture, &target) {
            (Some(capture), _) if capturing => Some(capture.texture.create_view(&wgpu::TextureViewDescriptor::default())),
            (_, Some(target)) => Some(target.texture.create_view(&wgpu::TextureViewDescriptor::default())),
            _ => None,
        };
        if let Some(view) = &view {
            let pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("embed"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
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
        let read_back = match &mut self.capture {
            Some(capture) if capturing => Some(capture.copy_textures(&self.render.device, target.as_ref(), &mut encoder)),
            _ => None,
        };
        // always submitted, so the buffers written above never pile up
        self.render.queue.submit(user.into_iter().chain([encoder.finish()]));
        if let (Some(buffer), Some(capture)) = (read_back, &self.capture) {
            capture.read_screen_rgba(buffer, screenshots);
            // the picture is handed over as the graphics device works on: a frame more keeps it working
            self.ctx.request_repaint();
        }
        self.free(delta);
        if let Some(target) = target {
            self.render.queue.present(target);
        }
    }

    /// The host is closing: the preferences are kept, and the control server ends with the Designer.
    pub fn close(&mut self) {
        let prefs = self.fig.session.prefs.clone();
        self.fig.services.save_prefs(&prefs);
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
