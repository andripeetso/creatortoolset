//! What the Designer asks of the computer it runs on, inside the host app's window: file dialogs, the clipboard, links
//! and where its preferences are kept. FigCraft's desktop app has its own of these (its `services`); this is the part
//! of it a view in another app needs.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use figcraft_engine::Prefs;
use figcraft_ui_egui::{DialogFuture, ManyFuture, Services, TextFuture};

pub struct Host {
    ctx: Option<egui::Context>,
    clipboard: Option<arboard::Clipboard>,
    /// The folder the host gave for what the person set (`dataDir`); nothing is kept without one.
    dir: Option<PathBuf>,
    prefs_not_saved: Option<String>,
    /// Where the last dialog ended, for the next one.
    last_folder: Arc<Mutex<Option<PathBuf>>>,
}

const PREFS_FILE: &str = "prefs.json";

impl Host {
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self { ctx: None, clipboard: arboard::Clipboard::new().ok(), dir, prefs_not_saved: None, last_folder: Arc::default() }
    }

    /// The preferences kept by an earlier run; `None` on a first run or when they do not read.
    pub fn prefs(&self) -> Option<Prefs> {
        let text = std::fs::read_to_string(self.dir.as_ref()?.join(PREFS_FILE)).ok()?;
        serde_json::from_str(&text).map_err(|e| log::warn!("the Designer's preferences do not read, starting with the defaults: {e}")).ok()
    }

    fn dialog(&self, title: &str) -> rfd::AsyncFileDialog {
        let dialog = rfd::AsyncFileDialog::new().set_title(title);
        match self.last_folder.lock().ok().and_then(|last| last.clone()).filter(|folder| folder.is_dir()) {
            Some(folder) => dialog.set_directory(folder),
            None => dialog,
        }
    }

    /// `pick`, with the folder of what it picks kept for the next dialog.
    fn remembering(&self, pick: impl Future<Output = Option<rfd::FileHandle>> + 'static, is_folder: bool) -> DialogFuture {
        let last = Arc::clone(&self.last_folder);
        Box::pin(async move {
            let path = pick.await?.path().to_path_buf();
            let folder = if is_folder { Some(path.as_path()) } else { path.parent() };
            if let (Some(folder), Ok(mut last)) = (folder, last.lock()) {
                *last = Some(folder.to_path_buf());
            }
            Some(path)
        })
    }
}

fn write_prefs(dir: &Path, prefs: &Prefs) -> Result<(), String> {
    let text = serde_json::to_string(prefs).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    // whole or not at all: a half-written file would lose every preference at the next start
    let tmp = dir.join(format!("{PREFS_FILE}.tmp"));
    std::fs::write(&tmp, text).and_then(|()| std::fs::rename(&tmp, dir.join(PREFS_FILE))).map_err(|e| e.to_string())
}

impl Services for Host {
    fn pick_open(&mut self, title: &str, exts: &[&str]) -> DialogFuture {
        let picked = self.remembering(self.dialog(title).add_filter("Supported files", exts).pick_file(), false);
        // a movie picked for a fill is copied as one dropped on the canvas is (video.rs)
        Box::pin(async move { crate::video::playable_all(vec![picked.await?]).await.pop() })
    }

    fn pick_open_many(&mut self, title: &str, exts: &[&str]) -> ManyFuture {
        let pick = self.dialog(title).add_filter("Supported files", exts).pick_files();
        let last = Arc::clone(&self.last_folder);
        Box::pin(async move {
            let paths: Vec<PathBuf> = pick.await?.iter().map(|file| file.path().to_path_buf()).collect();
            if let (Some(folder), Ok(mut last)) = (paths.first().and_then(|path| path.parent()), last.lock()) {
                *last = Some(folder.to_path_buf());
            }
            if paths.is_empty() {
                return None;
            }
            Some(crate::video::playable_all(paths).await)
        })
    }

    fn pick_save(&mut self, title: &str, name: &str, exts: &[&str]) -> DialogFuture {
        self.remembering(self.dialog(title).set_file_name(name).add_filter("File", exts).save_file(), false)
    }

    fn pick_folder(&mut self, title: &str) -> DialogFuture {
        self.remembering(self.dialog(title).pick_folder(), true)
    }

    fn set_egui_context(&mut self, ctx: &egui::Context) {
        self.ctx = Some(ctx.clone());
    }

    fn clipboard_set_text(&mut self, text: &str) {
        // through the frame's output, which `Designer::platform` writes to the system clipboard
        if let Some(ctx) = &self.ctx {
            ctx.copy_text(text.to_string());
        }
    }

    fn clipboard_get_text(&mut self) -> Option<String> {
        self.clipboard.as_mut()?.get_text().ok()
    }

    fn clipboard_read_text(&mut self) -> TextFuture {
        let read = self.clipboard.as_mut().ok_or(()).and_then(|clipboard| match clipboard.get_text() {
            Ok(text) => Ok(Some(text)),
            Err(arboard::Error::ContentNotAvailable) => Ok(None),
            Err(_) => Err(()),
        });
        Box::pin(std::future::ready(read))
    }

    fn clipboard_get_html(&mut self) -> Option<String> {
        self.clipboard.as_mut()?.get().html().ok()
    }

    fn clipboard_set_png(&mut self, w: u32, h: u32, rgba: &[u8]) {
        if let Some(clipboard) = self.clipboard.as_mut() {
            let _ = clipboard.set_image(arboard::ImageData { width: w as usize, height: h as usize, bytes: std::borrow::Cow::Borrowed(rgba) });
        }
    }

    fn clipboard_get_image(&mut self) -> Option<(u32, u32, Vec<u8>)> {
        let image = self.clipboard.as_mut()?.get_image().ok()?;
        let (w, h) = (u32::try_from(image.width).ok()?, u32::try_from(image.height).ok()?);
        // an absurd size or a buffer that does not match it is no picture to make room for
        if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 100_000_000 || image.bytes.len() != (w as usize) * (h as usize) * 4 {
            return None;
        }
        Some((w, h, image.bytes.into_owned()))
    }

    fn clipboard_image_file(&mut self) -> Option<PathBuf> {
        let files = self.clipboard.as_mut()?.get().file_list().ok()?;
        let [path] = files.as_slice() else { return None };
        Some(path.clone())
    }

    fn open_url(&mut self, url: &str) {
        if let Err(e) = open::that_detached(url) {
            log::warn!("could not open {url}: {e}");
        }
    }

    fn reveal_path(&mut self, path: &Path) {
        // Finder shows the file picked in its folder
        if let Err(e) = std::process::Command::new("/usr/bin/open").arg("-R").arg(path).spawn() {
            log::warn!("show in folder: {}: {e}", path.display());
        }
    }

    fn save_prefs(&mut self, prefs: &Prefs) {
        if let Some(dir) = &self.dir {
            self.prefs_not_saved = write_prefs(dir, prefs).err();
        }
    }

    fn prefs_not_saved(&mut self) -> Option<String> {
        self.prefs_not_saved.take()
    }
}

#[cfg(test)]
mod tests {
    use figcraft_engine::Prefs;

    use super::{Host, write_prefs};

    #[test]
    fn what_the_person_set_is_there_at_the_next_start() {
        let dir = std::env::temp_dir().join(format!("designer-prefs-{}", std::process::id()));
        assert!(Host::new(Some(dir.clone())).prefs().is_none(), "a first run has none");
        let set = Prefs { language: "et".into(), ..Prefs::default() };
        write_prefs(&dir, &set).unwrap();
        assert_eq!(Host::new(Some(dir.clone())).prefs().map(|p| p.language), Some("et".into()));
        // a file cut short is the defaults, never a start that fails
        std::fs::write(dir.join("prefs.json"), "{\"language\":").unwrap();
        assert!(Host::new(Some(dir.clone())).prefs().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
