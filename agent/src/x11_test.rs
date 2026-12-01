//! The session child against a real X server, natively: an Xvfb of the test's own (with a cookie, as a user's startx
//! makes one), xclip as the guest's programs, the test as the page (frames over the socketpair, as in src/sway_test.rs).
//! Skipped (saying so) where Xvfb, xauth or xclip isn't installed; the dev VM has them (docs/devenv.md).

use crate::TestDir;
use crate::clip::{HTML, PNG, TEXT};
use crate::frame::{self, ack};
use crate::session::{self, Jobs, Where};
use crate::sway_test::Page;
use crate::x11::{self, OWNER_WAIT};
use rustix::net::{AddressFamily, SocketFlags, SocketType, socketpair};
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

fn have(cmd: &str, arg: &str) -> bool {
    Command::new(cmd)
        .arg(arg)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok()
}

/// Xorg on the dummy driver: one screen, room for 2048×2048 (its outputs start at 1024×768).
const XORG_DUMMY: &str = "Section \"Device\"\n  Identifier \"d\"\n  Driver \"dummy\"\n  VideoRam 65536\nEndSection\nSection \"Screen\"\n  Identifier \"s\"\n  Device \"d\"\n  DefaultDepth 24\n  SubSection \"Display\"\n    Depth 24\n    Virtual 2048 2048\n  EndSubSection\nEndSection\n";

/// The tests one at a time within a process (`cargo test`'s threads), for their servers' and clients' timing. Nothing
/// depends on it across processes (two runs at once): each test's child reaches its own server alone, by its display
/// (`Where::display`) or, without one, through a sockets directory holding that server's alone; the stale-lock test
/// plants its files above the displays the others start from and touches no files but its own (`STALE_FROM`).
static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn skip() -> bool {
    let ok = have("Xvfb", "-help") && have("xauth", "-V") && have("xclip", "-version");
    if !ok {
        eprintln!("SKIPPED: no Xvfb, xauth or xclip (docs/devenv.md)");
    }
    !ok
}

struct Xvfb {
    /// Dropped before `dir` (fields drop in order): the server's log is in it.
    server: Server,
    dir: TestDir,
    n: u32,
    auth: PathBuf,
}

/// An X server on display `n`, stopped (see `stop`) when dropped, a failed test's too.
struct Server {
    child: Child,
    n: u32,
}

impl Xvfb {
    /// An Xvfb on a free display number, its cookie in a file of the test's own (`-auth`, as startx does).
    fn start(name: &str) -> Xvfb {
        Xvfb::start_with(name, false)
    }

    /// `start`, or with `xorg` an Xorg on the dummy driver (RandR's modes can be made and set on it, not on Xvfb's).
    fn start_with(name: &str, xorg: bool) -> Xvfb {
        // From the pid so that parallel test processes differ.
        let n = 100 + (std::process::id() % 400) * 2 + name.len() as u32 % 2;
        Xvfb::start_from(name, xorg, n, "xauth")
    }

    /// `start_with` from display `n` up: a free one (see `free`) whose server comes up as its own. Two processes can
    /// both find a display free; the server that loses it ends ("already active"), and the next free one is tried.
    /// `xauth` is the program that writes the cookie (a test's stub fails it).
    fn start_from(name: &str, xorg: bool, mut n: u32, xauth: &str) -> Xvfb {
        // A guard from the start, so that a failure before the server is up leaves no directory either.
        let dir = TestDir::new(&format!("waarm64-agent-x11-{name}-{}", std::process::id()));
        let auth = dir.join("Xauthority");
        for _ in 0..8 {
            while !free(n) {
                n += 1;
            }
            let cookie: String = (0..16)
                .map(|i| {
                    format!(
                        "{:02x}",
                        (std::process::id() as usize * 31 + i * 7 + n as usize) as u8
                    )
                })
                .collect();
            let st = Command::new(xauth)
                .arg("-f")
                .arg(&auth)
                .args(["add", &format!(":{n}"), "MIT-MAGIC-COOKIE-1", &cookie])
                .stderr(Stdio::null())
                .status()
                .unwrap();
            assert!(st.success(), "{xauth} failed: {st}");
            if let Some(server) = Server::on(&dir, &auth, n, xorg) {
                return Xvfb {
                    server,
                    dir,
                    n,
                    auth,
                };
            }
            n += 1;
        }
        panic!(
            "no display came up as this test's own: {}",
            std::fs::read_to_string(dir.join("xvfb.log")).unwrap_or_default()
        );
    }
}

impl Server {
    /// The server started on display `n` (its files in `dir`), once it's up as the display's own: alive, its pid in
    /// the lock, its socket listening. None if it ended first (the display another server's, its log says why).
    fn on(dir: &Path, auth: &Path, n: u32, xorg: bool) -> Option<Server> {
        let log = std::fs::File::create(dir.join("xvfb.log")).unwrap();
        let mut c = if xorg {
            std::fs::write(dir.join("xorg.conf"), XORG_DUMMY).unwrap();
            let mut c = Command::new("Xorg");
            c.arg(format!(":{n}"))
                .arg("-config")
                .arg(dir.join("xorg.conf"))
                .arg("-logfile")
                .arg(dir.join("xorg.log"))
                .arg("-auth")
                .arg(auth)
                .args(["-noreset", "-nolisten", "tcp"]);
            c
        } else {
            let mut c = Command::new("Xvfb");
            c.arg(format!(":{n}")).arg("-auth").arg(auth).args([
                "-nolisten",
                "tcp",
                "-screen",
                "0",
                "320x240x24",
            ]);
            c
        };
        let s = Server {
            child: c.stdout(Stdio::null()).stderr(log).spawn().unwrap(),
            n,
        };
        let end = Instant::now() + Duration::from_secs(20);
        loop {
            if s.ended() {
                return None;
            }
            if locked_by(n) == Some(s.child.id() as i32)
                && std::os::unix::net::UnixStream::connect(socket(n)).is_ok()
            {
                return Some(s);
            }
            assert!(
                Instant::now() < end,
                "the X server on :{n} didn't start: {}",
                std::fs::read_to_string(dir.join("xvfb.log")).unwrap_or_default()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Xvfb {
    fn cmd(&self, program: &str) -> Command {
        let mut c = Command::new(program);
        c.env("DISPLAY", format!(":{}", self.n))
            .env("XAUTHORITY", &self.auth)
            .env_remove("WAYLAND_DISPLAY");
        c
    }

    /// xclip with `args` (bounded); its exit code (None: killed) and its output.
    fn xclip(&self, args: &[&str]) -> (Option<i32>, Vec<u8>) {
        let out = self
            .cmd("timeout")
            .arg("10")
            .arg("xclip")
            .args(args)
            .stderr(Stdio::null())
            .output()
            .unwrap();
        assert_ne!(out.status.code(), Some(124), "xclip {args:?} hung");
        (out.status.code(), out.stdout)
    }

    /// The guest copies `bytes` as `target` (xclip stays to serve them, as wl-copy does).
    fn copy(&self, bytes: &[u8], target: &str) {
        let mut c = self
            .cmd("xclip")
            .args(["-i", "-selection", "clipboard", "-t", target])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        c.stdin.take().unwrap().write_all(bytes).unwrap();
        // xclip forks to serve the selection; the parent exits once it is set.
        assert!(c.wait().unwrap().success());
    }

    /// The guest pastes as `target`: its bytes, or None (nothing, or refused).
    fn paste(&self, target: &str) -> Option<Vec<u8>> {
        let (code, out) = self.xclip(&["-o", "-selection", "clipboard", "-t", target]);
        (code == Some(0)).then_some(out)
    }

    /// A paste in the background: its output once it ends.
    fn paste_later(&self, target: &str) -> std::thread::JoinHandle<Vec<u8>> {
        let mut c = self
            .cmd("timeout")
            .args(["20", "xclip", "-o", "-selection", "clipboard", "-t", target])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut out = c.stdout.take().unwrap();
        std::thread::spawn(move || {
            let mut b = Vec::new();
            out.read_to_end(&mut b).unwrap();
            let _ = c.wait();
            b
        })
    }

    fn at(&self, runtime: &Path) -> Where {
        Where {
            runtime: runtime.to_str().unwrap().to_owned(),
            x11: session::X11_DIR.into(),
            display: Some(self.n),
            jobs: Jobs {
                clip: true,
                resize: false,
                desktop: false,
                keymap: false,
            },
        }
    }
}

/// Display `n`'s lock file and socket (the X server makes both and removes them at its end, unless it's killed).
fn lock(n: u32) -> String {
    format!("/tmp/.X{n}-lock")
}
fn socket(n: u32) -> String {
    format!("{}/X{n}", session::X11_DIR)
}

/// The pid in display `n`'s lock (the X server writes it there, `%10d\n`); None without one, or while it's written.
fn locked_by(n: u32) -> Option<i32> {
    std::fs::read_to_string(lock(n)).ok()?.trim().parse().ok()
}

/// Whether display `n` is free: no lock nor socket, or a stale lock (its pid no process's, as the X server itself
/// judges a lock). Nothing is removed here: the server that takes `n` replaces a stale lock and socket itself, and a
/// removal after this check could hit another process's server's fresh ones.
fn free(n: u32) -> bool {
    if !Path::new(&lock(n)).exists() {
        return !Path::new(&socket(n)).exists();
    }
    locked_by(n)
        .and_then(rustix::process::Pid::from_raw)
        .is_some_and(|p| rustix::process::test_kill_process(p) == Err(rustix::io::Errno::SRCH))
}

impl Xvfb {
    fn stop(&mut self) {
        self.server.stop();
    }
}

impl Server {
    /// Whether the server has ended, without reaping it: a zombie (its pid held till `kill`'s removal is done), or
    /// reaped already. `try_wait` would reap it, and a server killed by something else (the OOM killer under a memory
    /// cap, a user) would leave its lock and socket behind.
    fn ended(&self) -> bool {
        use rustix::process::{Pid, WaitId, WaitIdOptions, waitid};
        let Some(p) = Pid::from_raw(self.child.id() as i32) else {
            return true;
        };
        !matches!(
            waitid(
                WaitId::Pid(p),
                WaitIdOptions::EXITED | WaitIdOptions::NOWAIT | WaitIdOptions::NOHANG,
            ),
            Ok(None)
        )
    }

    /// The server stopped as its user's session ends it (SIGTERM: it removes its lock and socket), waited for; killed
    /// if it doesn't end in 5 s. Either way `kill` reaps it, removing the files a server that ended without removing
    /// them left (one killed from outside).
    fn stop(&mut self) {
        if !self.ended() {
            if let Some(p) = rustix::process::Pid::from_raw(self.child.id() as i32) {
                let _ = rustix::process::kill_process(p, rustix::process::Signal::TERM);
            }
            let end = Instant::now() + Duration::from_secs(5);
            while !self.ended() && Instant::now() < end {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        self.kill(|| {});
    }

    /// The server killed if it still runs, its lock and socket removed if they're still its own (its pid in the lock),
    /// then reaped. The removal comes before the reaping: till then the server is a zombie whose pid `kill(pid, 0)`
    /// still finds, so no other process's server judges the lock stale and takes the display between the check and
    /// the removal (`between`: a test's step there), and the files removed are never another server's. Nothing reaps
    /// it before (`ended`); a server reaped already (a second stop) is left alone.
    fn kill(&mut self, between: impl FnOnce()) {
        use rustix::process::{Pid, WaitId, WaitIdOptions, waitid};
        let _ = self.child.kill();
        let pid = self.child.id() as i32;
        let zombie = Pid::from_raw(pid).is_some_and(|p| {
            waitid(
                WaitId::Pid(p),
                WaitIdOptions::EXITED | WaitIdOptions::NOWAIT,
            )
            .is_ok()
        });
        if zombie && locked_by(self.n) == Some(pid) {
            between();
            let _ = std::fs::remove_file(lock(self.n));
            let _ = std::fs::remove_file(socket(self.n));
        }
        let _ = self.child.wait();
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
    }
}

fn text(n: usize) -> Vec<u8> {
    (0..n)
        .flat_map(|i| format!("line {i}, ünïcödé\n").into_bytes())
        .collect()
}

/// The page's end and the child on a thread, at `at`; a runtime directory of the test's own (no compositor in it).
fn child(at: impl FnOnce(&Path) -> Where, name: &str) -> (Page, Served, TestDir) {
    let runtime = TestDir::new(&format!(
        "waarm64-agent-x11run-{name}-{}",
        std::process::id()
    ));
    let (mine, theirs) = socketpair(
        AddressFamily::UNIX,
        SocketType::STREAM,
        SocketFlags::CLOEXEC,
        None,
    )
    .unwrap();
    let w = at(&runtime);
    let child = std::thread::spawn(move || session::serve_at(theirs, w, 0x0200_0000));
    let page = Page {
        fd: mine,
        reader: frame::Reader::default(),
        frames: Vec::new(),
    };
    (page, child, runtime)
}

type Served = std::thread::JoinHandle<Result<&'static str, (&'static str, rustix::io::Errno)>>;
/// An OFFER: its serial, its types (with their sizes) and its inline bytes.
type Offered = (u32, Vec<(String, u32)>, Option<Vec<u8>>);

/// The next OFFER: its serial, types and inline bytes.
fn offer(page: &mut Page, ms: u64) -> Option<Offered> {
    let p = page.next(frame::OFFER, ms)?;
    let o = frame::Offer::decode(&p).unwrap();
    Some((
        o.serial,
        o.types.iter().map(|(t, s)| (t.to_string(), *s)).collect(),
        o.inline.map(|b| b.to_vec()),
    ))
}

/// The page requests the guest's offer `serial` as `mime`: its bytes (MOREs as they come), or None (DATA FAIL).
fn fetch(page: &mut Page, serial: u32, id: u32, mime: &str) -> Option<Vec<u8>> {
    let mut req = Vec::new();
    frame::Request { serial, id, mime }.encode(&mut req);
    page.send(frame::REQUEST, &req);
    let mut got = Vec::new();
    loop {
        let p = page
            .next(frame::DATA, 10_000)
            .unwrap_or_else(|| panic!("no DATA for request {id}: {} bytes so far", got.len()));
        let (i, flags, b) = frame::decode_data(&p).unwrap();
        assert_eq!(i, id);
        if flags & frame::DATA_FAIL != 0 {
            return None;
        }
        got.extend_from_slice(b);
        if flags & frame::DATA_END != 0 {
            return Some(got);
        }
        page.send(frame::MORE, &frame::more(id, 1));
    }
}

/// The page's OFFER (types with sizes; the first's bytes inline if given), held (ACK).
fn host_offer(page: &mut Page, serial: u32, types: Vec<(&str, u32)>, inline: Option<&[u8]>) {
    let mut o = Vec::new();
    frame::Offer {
        serial,
        types,
        inline,
    }
    .encode(&mut o);
    page.send(frame::OFFER, &o);
    assert_eq!(
        page.next(frame::ACK, 3000).as_deref(),
        Some(&frame::ack(serial, ack::HELD)[..])
    );
}

/// Answers the agent's next REQUEST (for offer `serial`, as `mime`) with `bytes`, within its credit.
fn answer(page: &mut Page, serial: u32, mime: &str, bytes: &[u8]) {
    let p = page.next(frame::REQUEST, 10_000).expect("a REQUEST");
    let r = frame::Request::decode(&p).unwrap();
    assert_eq!((r.serial, r.mime), (serial, mime));
    let chunks: Vec<&[u8]> = bytes.chunks(frame::CHUNK).collect();
    let (mut sent, mut credit) = (0, frame::CREDIT as usize);
    while sent < chunks.len() {
        while credit > 0 && sent < chunks.len() {
            let end = sent + 1 == chunks.len();
            let mut d = Vec::new();
            frame::data(
                r.id,
                if end { frame::DATA_END } else { 0 },
                chunks[sent],
                &mut d,
            );
            page.send(frame::DATA, &d);
            sent += 1;
            credit -= 1;
        }
        if sent < chunks.len() {
            let m = page.next(frame::MORE, 10_000).expect("a MORE");
            let (id, n) = frame::decode_more(&m).unwrap();
            if id == r.id {
                credit += n as usize;
            }
        }
    }
}

#[test]
fn shares_the_x_servers_clipboard_both_ways() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let x = Xvfb::start("both");
    let (mut page, child, _runtime) = child(|r| x.at(r), "both");
    assert!(
        page.next(frame::SESSION, 5000).is_some(),
        "SESSION once on the X server"
    );

    // Guest to host: short text inline, as the page's type.
    x.copy("from the guest ☃".as_bytes(), "UTF8_STRING");
    let (serial, types, inline) = offer(&mut page, 5000).expect("an OFFER for xclip's copy");
    assert!(serial > 0x0200_0000);
    assert_eq!(types, [(TEXT.to_owned(), "from the guest ☃".len() as u32)]);
    assert_eq!(inline.as_deref(), Some("from the guest ☃".as_bytes()));
    // 500 KB: one property (xclip sets it whole), read in CHUNKs from its offset.
    let long = text(25000);
    assert!(long.len() > 8 * session_chunk() && long.len() < 1 << 20);
    x.copy(&long, "UTF8_STRING");
    let (serial, types, inline) = offer(&mut page, 5000).expect("an OFFER for the long text");
    assert_eq!((types[0].1, inline), (frame::UNKNOWN, None));
    let got = fetch(&mut page, serial, 1, TEXT).expect("the long text");
    assert!(
        got == long,
        "the long text: {} bytes of {}",
        got.len(),
        long.len()
    );
    // 2 MB: past xclip's chunk (its server's largest request), so by INCR.
    let huge = text(110_000);
    assert!(huge.len() > 2 << 20);
    x.copy(&huge, "UTF8_STRING");
    let (serial, _, _) = offer(&mut page, 5000).expect("an OFFER for the huge text");
    let got = fetch(&mut page, serial, 2, TEXT).expect("the huge text");
    assert!(got == huge, "INCR: {} bytes of {}", got.len(), huge.len());
    // An image alone (its bytes as they are: the agent reads no picture), requested by its type.
    let png: Vec<u8> = (0..300_000u32).map(|i| (i * 7 + i / 255) as u8).collect();
    x.copy(&png, PNG);
    let (serial, types, _) = offer(&mut page, 5000).expect("an OFFER for the image");
    assert_eq!(types, [(PNG.to_owned(), frame::UNKNOWN)]);
    assert!(fetch(&mut page, serial, 3, PNG).unwrap() == png);
    // HTML alone.
    x.copy(b"<b>bold</b>", HTML);
    let (serial, types, _) = offer(&mut page, 5000).expect("an OFFER for HTML");
    assert_eq!(types, [(HTML.to_owned(), frame::UNKNOWN)]);
    assert_eq!(
        fetch(&mut page, serial, 4, HTML).as_deref(),
        Some(&b"<b>bold</b>"[..])
    );
    // A stale serial fails.
    assert_eq!(fetch(&mut page, serial - 1, 5, HTML), None);

    // Host to guest: inline text, held and pasted (twice: the cache) under each of its names.
    host_offer(&mut page, 5, vec![(TEXT, 9)], Some(b"host text"));
    for t in [
        "UTF8_STRING",
        "STRING",
        "TEXT",
        "text/plain;charset=utf-8",
        "UTF8_STRING",
    ] {
        assert_eq!(x.paste(t).as_deref(), Some(&b"host text"[..]), "as {t}");
    }
    assert!(
        page.next(frame::REQUEST, 200).is_none(),
        "inline: no request"
    );
    let targets = String::from_utf8(x.paste("TARGETS").unwrap()).unwrap();
    for t in [
        "TARGETS",
        "UTF8_STRING",
        "STRING",
        "TEXT",
        "text/plain;charset=utf-8",
    ] {
        assert!(
            targets.lines().any(|l| l == t),
            "TARGETS has {t}: {targets:?}"
        );
    }
    assert!(
        !targets.contains("image/png"),
        "no image offered: {targets:?}"
    );
    assert_eq!(x.paste("image/png"), None, "a type not offered: refused");
    // The host's text copied back by a guest program: no OFFER (echo suppression).
    x.copy(b"host text", "UTF8_STRING");
    assert!(
        offer(&mut page, 1000).is_none(),
        "the host's own text offered back"
    );
    // 400 KB, lazy: past the threshold, so the requestor gets it by INCR.
    let big = text(20000);
    host_offer(&mut page, 6, vec![(TEXT, big.len() as u32)], None);
    let paste = x.paste_later("UTF8_STRING");
    answer(&mut page, 6, TEXT, &big);
    let b = paste.join().unwrap();
    assert!(
        b == big,
        "INCR to xclip: {} bytes of {}",
        b.len(),
        big.len()
    );
    // Text, HTML and an image in one offer: each by its type; TARGETS lists them.
    let html = b"<p>from the <i>host</i></p>".to_vec();
    host_offer(
        &mut page,
        7,
        vec![
            (TEXT, 4),
            (HTML, html.len() as u32),
            (PNG, png.len() as u32),
        ],
        Some(b"host"),
    );
    let targets = String::from_utf8(x.paste("TARGETS").unwrap()).unwrap();
    assert!(
        targets.contains("text/html") && targets.contains("image/png"),
        "{targets:?}"
    );
    let p = x.paste_later(HTML);
    answer(&mut page, 7, HTML, &html);
    assert_eq!(p.join().unwrap(), html);
    let p = x.paste_later(PNG);
    answer(&mut page, 7, PNG, &png);
    assert!(p.join().unwrap() == png, "the image by INCR");
    assert_eq!(x.paste("UTF8_STRING").as_deref(), Some(&b"host"[..]));

    // PAUSE: the host's text leaves the clipboard; the guest's copies aren't offered; RESUME: they are again.
    page.send(frame::PAUSE, &[]);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        x.paste("UTF8_STRING"),
        None,
        "paused: the host's text is gone"
    );
    x.copy(b"while paused", "UTF8_STRING");
    assert!(offer(&mut page, 1000).is_none(), "paused: offered");
    page.send(frame::RESUME, &[]);
    x.copy(b"after the pause", "UTF8_STRING");
    let (_, _, inline) = offer(&mut page, 5000).expect("an OFFER after RESUME");
    assert_eq!(inline.as_deref(), Some(&b"after the pause"[..]));

    // The server goes: SESSION again.
    drop(x);
    assert!(
        page.next(frame::SESSION, 5000).is_some(),
        "SESSION when the X server went"
    );
    drop(page);
    assert_eq!(child.join().unwrap(), Ok("session: the parent is gone"));
}

fn session_chunk() -> usize {
    crate::x11::CHUNK
}

/// A compositor without data-control (the test's: it answers the registry with no globals): the X server's clipboard
/// is shared instead (Xwayland's, under such a compositor), found by the user's processes, not a session file.
#[test]
fn a_compositor_without_data_control_gives_way_to_x11() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    // Another server of the user's on a lower display (another test process's, here the test's own): the child, which
    // tries the user's displays lowest first, is pointed at a sockets directory holding the test's server's alone.
    let other = Xvfb::start("nodc-other");
    let x = Xvfb::start_from("nodc", false, other.n + 1, "xauth");
    let runtime = TestDir::new(&format!("waarm64-agent-x11run-nodc-{}", std::process::id()));
    let sockets = TestDir::new(&format!(
        "waarm64-agent-x11sock-nodc-{}",
        std::process::id()
    ));
    std::os::unix::fs::symlink(socket(x.n), sockets.join(format!("X{}", x.n))).unwrap();
    let listener = std::os::unix::net::UnixListener::bind(runtime.join("wayland-0")).unwrap();
    // The compositor: get_registry (new_id 2) and sync (new_id 3) come; the callback's done, and nothing else.
    let compositor = std::thread::spawn(move || {
        let (mut s, _) = listener.accept().unwrap();
        let mut buf = [0u8; 24];
        s.read_exact(&mut buf).unwrap();
        let mut done = Vec::new();
        for w in [3u32, 12 << 16, 1] {
            done.extend_from_slice(&w.to_ne_bytes());
        }
        s.write_all(&done).unwrap();
        // Held open until the test ends (the child's end closes it).
        let _ = s.read(&mut [0u8; 64]);
    });
    let (mine, theirs) = socketpair(
        AddressFamily::UNIX,
        SocketType::STREAM,
        SocketFlags::CLOEXEC,
        None,
    )
    .unwrap();
    // No session file's display: the child finds the user's (Xvfb's own command line names it).
    let w = Where {
        runtime: runtime.to_str().unwrap().to_owned(),
        x11: sockets.to_str().unwrap().to_owned(),
        display: None,
        jobs: Jobs {
            clip: true,
            resize: false,
            desktop: false,
            keymap: false,
        },
    };
    let child = std::thread::spawn(move || session::serve_at(theirs, w, 0x0300_0000));
    let mut page = Page {
        fd: mine,
        reader: frame::Reader::default(),
        frames: Vec::new(),
    };
    assert!(
        page.next(frame::SESSION, 8000).is_some(),
        "SESSION once on the X server"
    );
    x.copy(b"through X11", "UTF8_STRING");
    let (_, _, inline) = offer(&mut page, 5000).expect("an OFFER");
    assert_eq!(inline.as_deref(), Some(&b"through X11"[..]));
    host_offer(&mut page, 9, vec![(TEXT, 4)], Some(b"back"));
    assert_eq!(x.paste("UTF8_STRING").as_deref(), Some(&b"back"[..]));
    drop(page);
    assert_eq!(child.join().unwrap(), Ok("session: the parent is gone"));
    drop(x);
    let _ = compositor.join();
}

/// A raw X client of the test's own: the guest's other programs where xclip can't play them (an owner that never
/// answers, a requestor of two INCR transfers on one window). Blocking, its requests written by hand.
struct Raw {
    s: std::os::unix::net::UnixStream,
    inb: Vec<u8>,
    seq: u16,
    base: u32,
    root: u32,
    next: u32,
    /// Events read while waiting for something else.
    events: Vec<Vec<u8>>,
}

const SELECTION_REQUEST: u8 = 30;
const SELECTION_NOTIFY: u8 = 31;
const PROPERTY_NOTIFY: u8 = 28;

impl Raw {
    fn connect(x: &Xvfb) -> Raw {
        let mut s =
            std::os::unix::net::UnixStream::connect(format!("/tmp/.X11-unix/X{}", x.n)).unwrap();
        let cookie = x11::xauth_cookie(&std::fs::read(&x.auth).unwrap(), x.n, "");
        let mut out = Vec::new();
        x11::setup_request(cookie.as_deref(), &mut out);
        s.write_all(&out).unwrap();
        let mut r = Raw {
            s,
            inb: Vec::new(),
            seq: 0,
            base: 0,
            root: 0,
            next: 0,
            events: Vec::new(),
        };
        loop {
            match x11::setup_reply(&r.inb).unwrap() {
                Some((x11::Setup::Ok { root, base, .. }, size)) => {
                    r.inb.drain(..size);
                    (r.root, r.base) = (root, base);
                    return r;
                }
                Some((x11::Setup::Refused(why), _)) => panic!("the X server refused: {why}"),
                None => assert!(r.fill(Duration::from_secs(5)), "no setup reply"),
            }
        }
    }

    /// Reads what came within `t`; false if nothing did.
    fn fill(&mut self, t: Duration) -> bool {
        self.s
            .set_read_timeout(Some(t.max(Duration::from_millis(1))))
            .unwrap();
        let mut b = [0u8; 65536];
        match self.s.read(&mut b) {
            Ok(0) => panic!("the X server closed the connection"),
            Ok(n) => {
                self.inb.extend_from_slice(&b[..n]);
                true
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                false
            }
            Err(e) => panic!("{e}"),
        }
    }

    fn send(&mut self, opcode: u8, data: u8, f: impl FnOnce(x11::Req<'_>) -> x11::Req<'_>) -> u16 {
        let mut out = Vec::new();
        f(x11::Req::new(&mut out, opcode, data)).done();
        self.s.write_all(&out).unwrap();
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    /// The next message within `t`, whole.
    fn message(&mut self, t: Duration) -> Option<Vec<u8>> {
        let end = Instant::now() + t;
        loop {
            if let Some((_, size)) = x11::split(&self.inb).unwrap() {
                return Some(self.inb.drain(..size).collect());
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            self.fill(left);
        }
    }

    fn reply(&mut self, seq: u16) -> Vec<u8> {
        loop {
            let m = self.message(Duration::from_secs(5)).expect("a reply");
            match m[0] {
                0 => panic!("X error {} for request {}", m[1], m[10]),
                1 if x11::u16_at(&m, 2) == seq => return m,
                1 => {}
                _ => self.events.push(m),
            }
        }
    }

    /// The next event that `f` takes (those it doesn't are kept), within `ms`.
    fn event(&mut self, ms: u64, f: impl Fn(&[u8]) -> bool) -> Option<Vec<u8>> {
        if let Some(i) = self.events.iter().position(|e| f(e)) {
            return Some(self.events.remove(i));
        }
        let end = Instant::now() + Duration::from_millis(ms);
        loop {
            let m = self.message(end.saturating_duration_since(Instant::now()))?;
            match m[0] {
                0 => panic!("X error {} for request {}", m[1], m[10]),
                1 => {}
                _ if f(&m) => return Some(m),
                _ => self.events.push(m),
            }
        }
    }

    fn atom(&mut self, name: &str) -> u32 {
        let seq = self.send(16, 0, |r| {
            r.u16(name.len() as u16).u16(0).bytes(name.as_bytes())
        });
        x11::u32_at(&self.reply(seq), 8)
    }

    /// An InputOnly window of ours, hearing `mask`'s events.
    fn window(&mut self, mask: u32) -> u32 {
        self.next += 1;
        let (w, root) = (self.base | self.next, self.root);
        self.send(1, 0, |r| {
            r.u32(w)
                .u32(root)
                .u16(0)
                .u16(0)
                .u16(1)
                .u16(1)
                .u16(0)
                .u16(2)
                .u32(0)
                .u32(1 << 11)
                .u32(mask)
        });
        w
    }

    /// GetInputFocus's round trip: the requests before it are done.
    fn sync(&mut self) {
        let seq = self.send(43, 0, |r| r);
        self.reply(seq);
    }

    /// Window `w`'s property `p`, deleted: its type and value.
    fn take(&mut self, w: u32, p: u32) -> (u32, Vec<u8>) {
        let seq = self.send(20, 1, |r| r.u32(w).u32(p).u32(0).u32(0).u32(1 << 20));
        let reply = self.reply(seq);
        let (ty, _, value) = x11::property(&reply).unwrap();
        (ty, value.to_vec())
    }

    /// An INCR transfer into `w`'s property `p` (its INCR value taken already): each new value taken, until an empty
    /// one; None if one didn't come within `ms`.
    fn incr(&mut self, w: u32, p: u32, ms: u64) -> Option<Vec<u8>> {
        let mut got = Vec::new();
        loop {
            self.event(ms, |e| {
                e[0] & 0x7f == PROPERTY_NOTIFY
                    && x11::u32_at(e, 4) == w
                    && x11::u32_at(e, 8) == p
                    && e[16] == 0
            })?;
            let (_, v) = self.take(w, p);
            if v.is_empty() {
                return Some(got);
            }
            got.extend_from_slice(&v);
        }
    }
}

/// A guest program that takes the clipboard and never answers a request for it: its connection and its window.
fn silent_owner(x: &Xvfb) -> (Raw, u32) {
    let mut o = Raw::connect(x);
    let clip = o.atom("CLIPBOARD");
    let w = o.window(0);
    o.send(22, 0, |r| r.u32(w).u32(clip).u32(0));
    o.sync();
    (o, w)
}

#[test]
fn owners_that_never_answer_hold_nothing_for_long() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let x = Xvfb::start("silent");
    let (mut page, child, _runtime) = child(|r| x.at(r), "silent");
    assert!(page.next(frame::SESSION, 5000).is_some());
    let asked = |e: &[u8]| e[0] & 0x7f == SELECTION_REQUEST;
    // Seven owners in turn (more than the conversions' slots) take the clipboard, get the agent's TARGETS and exit
    // without an answer (the server answers only for an owner gone before the request).
    for k in 0..7 {
        let (mut o, _) = silent_owner(&x);
        assert!(
            o.event(5000, asked).is_some(),
            "the agent's TARGETS never reached silent owner {k}"
        );
    }
    x.copy(b"after the silent owners", "UTF8_STRING");
    let (_, _, inline) = offer(&mut page, 5000).expect("an OFFER after owners that never answered");
    assert_eq!(inline.as_deref(), Some(&b"after the silent owners"[..]));
    // One that stays (as xclip does while it serves an INCR to another requestor) and takes the clipboard again: its
    // second TARGETS comes once the first's wait ended.
    let (mut o, w) = silent_owner(&x);
    assert!(o.event(5000, asked).is_some(), "the first TARGETS");
    let clip = o.atom("CLIPBOARD");
    o.send(22, 0, |r| r.u32(w).u32(clip).u32(0));
    o.sync();
    assert!(
        o.event(OWNER_WAIT.as_millis() as u64 + 3000, asked)
            .is_some(),
        "the owner's second TARGETS, behind the first that it never answered"
    );
    drop(o);
    x.copy(b"and after", "UTF8_STRING");
    let (_, _, inline) = offer(&mut page, 5000).expect("an OFFER after the one that stayed");
    assert_eq!(inline.as_deref(), Some(&b"and after"[..]));
    drop(page);
    assert_eq!(child.join().unwrap(), Ok("session: the parent is gone"));
}

/// xclip pasting in the background: its exit code (None: killed) and output once it ends.
fn paste_job(x: &Xvfb, target: &str) -> std::thread::JoinHandle<(Option<i32>, Vec<u8>)> {
    let c = x
        .cmd("timeout")
        .args(["20", "xclip", "-o", "-selection", "clipboard", "-t", target])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    std::thread::spawn(move || {
        let out = c.wait_with_output().unwrap();
        (out.status.code(), out.stdout)
    })
}

#[test]
fn a_failed_host_transfer_is_refused_not_pasted_empty() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let x = Xvfb::start("refuse");
    let (mut page, child, _runtime) = child(|r| x.at(r), "refuse");
    assert!(page.next(frame::SESSION, 5000).is_some());
    let t = text(5000);
    host_offer(&mut page, 3, vec![(TEXT, t.len() as u32)], None);
    // The page fails the request (its offer gone, a cap): the requestor hears a refusal (no property). xclip then asks
    // for STRING, failed too.
    let paste = paste_job(&x, "UTF8_STRING");
    let mut failed = 0;
    while let Some(p) = page.next(frame::REQUEST, if failed == 0 { 10_000 } else { 2000 }) {
        let r = frame::Request::decode(&p).unwrap();
        let mut d = Vec::new();
        frame::data(r.id, frame::DATA_FAIL, &[], &mut d);
        page.send(frame::DATA, &d);
        failed += 1;
    }
    assert!(failed > 0, "no REQUEST");
    let (code, out) = paste.join().unwrap();
    assert_ne!(code, Some(124), "xclip hung");
    assert_ne!(
        code,
        Some(0),
        "xclip took a failed transfer for a paste of {} bytes",
        out.len()
    );
    // Answered whole, the same offer pastes.
    let paste = paste_job(&x, "UTF8_STRING");
    answer(&mut page, 3, TEXT, &t);
    let (code, out) = paste.join().unwrap();
    assert!(
        code == Some(0) && out == t,
        "the paste after: {code:?}, {} bytes",
        out.len()
    );
    drop(page);
    assert_eq!(child.join().unwrap(), Ok("session: the parent is gone"));
}

#[test]
fn two_incr_transfers_to_one_window_both_end() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let x = Xvfb::start("twoincr");
    let (mut page, child, _runtime) = child(|r| x.at(r), "twoincr");
    assert!(page.next(frame::SESSION, 5000).is_some());
    // Past the threshold (the server's largest request, 256 KiB): by INCR; small enough that the agent holds it all
    // before the requestor takes a chunk (the page answers both requests first).
    let t = text(16000);
    assert!(t.len() > 262_144 && t.len() < 480_000, "{}", t.len());
    host_offer(&mut page, 4, vec![(TEXT, t.len() as u32)], None);
    let mut r = Raw::connect(&x);
    let (clip, utf8, incr) = (r.atom("CLIPBOARD"), r.atom("UTF8_STRING"), r.atom("INCR"));
    let (pa, pb) = (r.atom("WAARM64_TEST_A"), r.atom("WAARM64_TEST_B"));
    // One window, two properties (as a MULTIPLE does, or two pastes in a row from one program).
    let w = r.window(1 << 22);
    for p in [pa, pb] {
        r.send(24, 0, |q| q.u32(w).u32(clip).u32(utf8).u32(p).u32(0));
    }
    answer(&mut page, 4, TEXT, &t);
    answer(&mut page, 4, TEXT, &t);
    for p in [pa, pb] {
        r.event(5000, |e| {
            e[0] & 0x7f == SELECTION_NOTIFY && x11::u32_at(e, 20) == p
        })
        .expect("a SelectionNotify");
    }
    // The INCR values' own PropertyNotify (before the SelectionNotify): not a chunk.
    r.events.retain(|e| e[0] & 0x7f != PROPERTY_NOTIFY);
    assert_eq!(r.take(w, pa).0, incr, "A by INCR");
    let a = r.incr(w, pa, 5000).expect("A's chunks");
    assert!(a == t, "A: {} bytes of {}", a.len(), t.len());
    assert_eq!(r.take(w, pb).0, incr, "B by INCR");
    let b = r
        .incr(w, pb, 3000)
        .expect("B's chunks: none came after A's transfer ended");
    assert!(b == t, "B: {} bytes of {}", b.len(), t.len());
    drop(page);
    assert_eq!(child.join().unwrap(), Ok("session: the parent is gone"));
}

impl Xvfb {
    /// The screen's size as xrandr says it (`current W x H`).
    fn screen(&self) -> Option<(u32, u32)> {
        let out = self.cmd("timeout").args(["5", "xrandr"]).output().ok()?;
        let s = String::from_utf8(out.stdout).ok()?;
        let at = s.find("current ")? + 8;
        let mut it = s[at..].split(',').next()?.split(" x ");
        Some((
            it.next()?.trim().parse().ok()?,
            it.next()?.trim().parse().ok()?,
        ))
    }

    fn screen_becomes(&self, size: (u32, u32), ms: u64) -> bool {
        let end = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < end {
            if self.screen() == Some(size) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    }
}

#[test]
fn sets_an_x_servers_screen_to_the_pages_size_without_the_clipboard() {
    let dummy = std::path::Path::new("/usr/lib64/xorg/modules/drivers/dummy_drv.so").exists()
        || std::path::Path::new("/usr/lib/xorg/modules/drivers/dummy_drv.so").exists();
    if !have("Xorg", "-version") || !dummy || !have("xrandr", "--version") || !have("xauth", "-V") {
        eprintln!("SKIPPED: no Xorg with the dummy driver, xrandr or xauth (docs/devenv.md)");
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let x = Xvfb::start_with("randr", true);
    assert!(
        x.screen_becomes((1024, 768), 10_000),
        "Xorg's own size: {:?}",
        x.screen()
    );
    let size = |w: u32, h: u32| [w.to_le_bytes(), h.to_le_bytes()].concat();
    let (mut page, served, _runtime) = child(
        |r| Where {
            jobs: Jobs {
                clip: false,
                resize: true,
                desktop: false,
                keymap: false,
            },
            ..x.at(r)
        },
        "randr",
    );
    // A size no mode has: made, then set (the screen grown to it).
    page.send(frame::DISPLAY, &size(1200, 904));
    assert!(x.screen_becomes((1200, 904), 10_000), "{:?}", x.screen());
    // Smaller, one of the output's own modes.
    page.send(frame::DISPLAY, &size(800, 600));
    assert!(x.screen_becomes((800, 600), 10_000), "{:?}", x.screen());
    // Wider but shorter than now: the screen grown in one side, then sized to the mode.
    page.send(frame::DISPLAY, &size(1024, 576));
    assert!(x.screen_becomes((1024, 576), 10_000), "{:?}", x.screen());
    // The made mode again: made once more (the last was deleted when the screen left it).
    page.send(frame::DISPLAY, &size(1200, 904));
    assert!(x.screen_becomes((1200, 904), 10_000), "{:?}", x.screen());
    // Another made size, then one of the output's own: the modes made are deleted once left (review 5).
    page.send(frame::DISPLAY, &size(1000, 704));
    assert!(x.screen_becomes((1000, 704), 10_000), "{:?}", x.screen());
    page.send(frame::DISPLAY, &size(800, 600));
    assert!(x.screen_becomes((800, 600), 10_000), "{:?}", x.screen());
    let modes = String::from_utf8_lossy(&x.cmd("xrandr").output().unwrap().stdout).into_owned();
    let has = |m: &str| {
        modes
            .lines()
            .any(|l| l.trim_start().starts_with(&format!("{m} ")))
    };
    assert!(
        !has("1200x904") && !has("1000x704"),
        "no mode made is left: {modes}"
    );
    assert!(page.next(frame::SESSION, 300).is_none(), "no clipboard");
    drop(page);
    assert_eq!(served.join().unwrap(), Ok("session: the parent is gone"));
}

#[test]
fn says_when_an_x11_session_is_up_and_when_it_goes() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let mut x = Xvfb::start("desktop");
    let (mut page, served, _runtime) = child(
        |r| Where {
            jobs: Jobs {
                clip: false,
                resize: false,
                desktop: true,
                keymap: false,
            },
            ..x.at(r)
        },
        "desktop",
    );
    assert_eq!(
        page.next(frame::DESKTOP, 5000).as_deref(),
        Some(&[frame::desktop::X11][..]),
        "up once the server took us"
    );
    x.stop();
    assert_eq!(
        page.next(frame::DESKTOP, 5000).as_deref(),
        Some(&[frame::desktop::NONE][..]),
        "down when it goes"
    );
    assert!(page.next(frame::SESSION, 300).is_none(), "no clipboard");
    drop(page);
    assert_eq!(served.join().unwrap(), Ok("session: the parent is gone"));
}

/// An X server that takes the setup and then fails it (an error to the clipboard's first request, as one without what
/// the setup asks for): the child tries it again at the retries' pace, not in a loop (review M1).
#[test]
fn a_server_that_fails_the_setup_is_not_reconnected_in_a_loop() {
    use std::os::unix::net::UnixListener;
    let dir = TestDir::new(&format!("waarm64-agent-x11-failing-{}", std::process::id()));
    let listener = UnixListener::bind(dir.join("X7")).unwrap();
    listener.set_nonblocking(true).unwrap();
    let w = Where {
        runtime: String::new(),
        x11: dir.to_str().unwrap().to_owned(),
        display: Some(7),
        jobs: Jobs {
            clip: true,
            resize: false,
            desktop: false,
            keymap: false,
        },
    };
    let (page, child, _runtime) = child(
        |r| Where {
            runtime: r.to_str().unwrap().to_owned(),
            ..w
        },
        "failing",
    );
    // The setup's reply: a success with one screen (root 0x100), ids from 0x200000; then an error to request 1.
    let mut setup = vec![0u8; 44];
    setup[0] = 1;
    setup[6..8].copy_from_slice(&9u16.to_le_bytes());
    setup[12..16].copy_from_slice(&0x0020_0000u32.to_le_bytes());
    setup[16..20].copy_from_slice(&0x001f_ffffu32.to_le_bytes());
    setup[26..28].copy_from_slice(&65535u16.to_le_bytes());
    setup[28] = 1;
    setup[40..44].copy_from_slice(&0x100u32.to_le_bytes());
    let mut error = vec![0u8; 32];
    error[1] = 2; // BadValue
    error[2..4].copy_from_slice(&1u16.to_le_bytes());
    let end = Instant::now() + Duration::from_millis(1500);
    let mut accepted = 0;
    let mut held = Vec::new();
    while Instant::now() < end {
        match listener.accept() {
            Ok((mut s, _)) => {
                accepted += 1;
                s.set_nonblocking(false).unwrap();
                s.set_read_timeout(Some(Duration::from_millis(500)))
                    .unwrap();
                let mut b = [0u8; 12];
                if s.read_exact(&mut b).is_ok() {
                    let _ = s.write_all(&setup);
                    let _ = s.write_all(&error);
                }
                held.push(s);
            }
            Err(_) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
    drop(page);
    let _ = child.join();
    assert!(accepted >= 1, "the child connected");
    assert!(
        accepted <= 12,
        "{accepted} connections in 1.5 s: reconnected in a loop"
    );
}

/// A test that fails leaves nothing in /tmp (a RAM tmpfs on the dev VM; #332): the X server's lock and socket, its
/// directory and the child's runtime directory all go as the failure unwinds.
#[test]
fn a_failed_test_leaves_no_display_or_directory_behind() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let made = std::sync::Mutex::new(None);
    let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let x = Xvfb::start("fails");
        let (mut page, _served, runtime) = child(|r| x.at(r), "fails");
        assert!(
            page.next(frame::SESSION, 5000).is_some(),
            "SESSION once on the X server"
        );
        *made.lock().unwrap() = Some((x.n, x.dir.to_path_buf(), runtime.to_path_buf()));
        panic!("the test fails (on purpose)");
    }));
    assert!(failed.is_err());
    let (n, dir, runtime) = made
        .into_inner()
        .unwrap()
        .expect("the server and the child were up");
    let left: Vec<String> = [
        lock(n),
        socket(n),
        dir.display().to_string(),
        runtime.display().to_string(),
    ]
    .into_iter()
    .filter(|p| Path::new(p).exists())
    .collect();
    assert!(left.is_empty(), "left in /tmp: {left:?}");
}

/// A display number from `n` up with no lock nor socket at all (for a test that plants them).
fn unused(mut n: u32) -> u32 {
    while Path::new(&lock(n)).exists() || Path::new(&socket(n)).exists() {
        n += 1;
    }
    n
}

/// A pid no process has: a child's, once it's reaped.
fn dead_pid() -> u32 {
    let mut c = Command::new("true").spawn().unwrap();
    c.wait().unwrap();
    c.id()
}

/// A display whose lock's pid is gone is free, and its lock and socket are left to the server that takes it, which
/// replaces them; one whose lock's pid is alive (any process's) isn't, and nothing of it is touched.
#[test]
fn a_stale_lock_is_free_for_the_server_to_take_and_a_live_one_is_not() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    stale_lock_case(STALE_FROM + std::process::id() % 1000, |_, _| {});
}

/// Where the stale-lock case plants its files: above the displays the other tests start from (`start_with`: 100 to
/// 899), so that their servers don't take its display while it holds planted files. Another process's run of the case
/// can still meet it there, and the case keeps to files it planted itself (`plant`, `clean`).
const STALE_FROM: u32 = 1000;

/// Display `n`'s lock and socket planted for `pid` (a lock as the X server writes it, a plain file for the socket),
/// both made new: false, nothing planted, if either is there already (another process's server took `n`).
fn plant(n: u32, pid: u32) -> bool {
    let new = |path: String, bytes: &[u8]| match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut f) => {
            f.write_all(bytes).unwrap();
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
        Err(e) => panic!("{path}: {e}"),
    };
    if !new(lock(n), format!("{pid:10}\n").as_bytes()) {
        return false;
    }
    if !new(socket(n), b"") {
        let _ = std::fs::remove_file(lock(n));
        return false;
    }
    true
}

/// Whether display `n`'s lock is the one planted for `pid`, and its socket a planted plain file.
fn planted(n: u32, pid: u32) -> (bool, bool) {
    (
        std::fs::read_to_string(lock(n)).is_ok_and(|s| s == format!("{pid:10}\n")),
        std::fs::symlink_metadata(socket(n)).is_ok_and(|m| m.file_type().is_file()),
    )
}

/// Display `n`'s files planted for `pid` removed, and only those: a server's lock (its own pid) and socket (a socket)
/// are left. The socket goes first, while the planted lock still holds the display.
fn clean(n: u32, pid: u32) {
    if planted(n, pid) == (true, true) {
        let _ = std::fs::remove_file(socket(n));
    }
    if planted(n, pid).0 {
        let _ = std::fs::remove_file(lock(n));
    }
}

/// `a_stale_lock_is_free_for_the_server_to_take_and_a_live_one_is_not` from display `from` up. `at` is called at its
/// steps (`"cleaned"`: the live lock removed; `"planted"`: the stale one planted) with the display, where another
/// process's server can take it: the case then goes on to the next display, its files never touched.
fn stale_lock_case(from: u32, mut at: impl FnMut(&str, u32)) {
    let mut n = unused(from);
    loop {
        let me = std::process::id();
        if !plant(n, me) {
            n = unused(n + 1);
            continue;
        }
        let live = free(n);
        let kept = planted(n, me) == (true, true);
        clean(n, me);
        assert!(!live && kept, "a live pid's lock: free {live}, kept {kept}");
        at("cleaned", n);
        let dead = dead_pid();
        if !plant(n, dead) {
            n = unused(n + 1);
            continue;
        }
        at("planted", n);
        let stale = free(n);
        let kept = planted(n, dead);
        if kept != (true, true) && locked_by(n).is_some_and(|p| p != dead as i32) {
            // Another process's server took the stale display: it's its own now.
            clean(n, dead);
            n = unused(n + 1);
            continue;
        }
        if !stale || kept != (true, true) {
            clean(n, dead);
        }
        assert!(stale, "a gone pid's lock isn't free");
        assert!(
            kept == (true, true),
            "free() removed a lock and socket (another process's server may have just made them)"
        );
        break;
    }
    let x = Xvfb::start_from("stale", false, n, "xauth");
    assert_eq!(x.n, n, "the server didn't take the stale display");
    let pid = x.server.child.id() as i32;
    assert_eq!(locked_by(n), Some(pid));
    x.copy(b"on the new server", "UTF8_STRING");
    assert_eq!(
        x.paste("UTF8_STRING").as_deref(),
        Some(&b"on the new server"[..]),
        "a client reaches the new server"
    );
    drop(x);
    let left = locked_by(n) == Some(pid);
    if left {
        let _ = std::fs::remove_file(socket(n));
        let _ = std::fs::remove_file(lock(n));
    }
    assert!(!left, "the server's lock and socket left");
}

/// Another process's server that takes the display while the stale-lock case has planted files there, or right after
/// it removed them, keeps its own lock and socket: the case never overwrites nor removes files it didn't plant, and
/// goes on to the next display.
#[test]
fn the_stale_lock_case_leaves_a_server_that_takes_its_display_alone() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    for step in ["cleaned", "planted"] {
        let mut other = None;
        let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            stale_lock_case(STALE_FROM + std::process::id() % 1000, |at, n| {
                if at == step && other.is_none() {
                    other = Some(Xvfb::start_from("taker", false, n, "xauth"));
                }
            })
        }));
        let o = other.expect("the other server started");
        let n = o.n;
        let (held, answers) = (
            locked_by(n),
            std::os::unix::net::UnixStream::connect(socket(n)).is_ok(),
        );
        assert!(
            held == Some(o.server.child.id() as i32) && answers,
            "{step}: the other server's files on :{n} touched (lock {held:?}, socket answers {answers})"
        );
        assert!(
            run.is_ok(),
            "{step}: the case failed with another server on :{n}"
        );
    }
}

/// A server killed by something else (the OOM killer under a memory cap, a user) leaves its lock and socket: once the
/// test stops it, they're gone too.
#[test]
fn a_server_killed_from_outside_leaves_nothing_once_stopped() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let x = Xvfb::start("outside");
    let n = x.n;
    let pid = rustix::process::Pid::from_raw(x.server.child.id() as i32).unwrap();
    rustix::process::kill_process(pid, rustix::process::Signal::KILL).unwrap();
    let end = Instant::now() + Duration::from_secs(5);
    while !matches!(
        rustix::process::waitid(
            rustix::process::WaitId::Pid(pid),
            rustix::process::WaitIdOptions::EXITED
                | rustix::process::WaitIdOptions::NOWAIT
                | rustix::process::WaitIdOptions::NOHANG,
        ),
        Ok(Some(_))
    ) {
        assert!(Instant::now() < end, "the killed server didn't end");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        Path::new(&lock(n)).exists() && Path::new(&socket(n)).exists(),
        "the killed server's files are gone before the stop (SIGKILL leaves them)"
    );
    drop(x);
    let left: Vec<String> = [lock(n), socket(n)]
        .into_iter()
        .filter(|p| Path::new(p).exists())
        .collect();
    assert!(left.is_empty(), "left in /tmp: {left:?}");
}

/// A server started on a display another one holds doesn't pass for up: it ends, and `start_from` goes on to the
/// next display, with a server of its own there.
#[test]
fn a_display_another_server_holds_is_never_taken_as_up() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let x = Xvfb::start("held");
    let dir = TestDir::new(&format!("waarm64-agent-x11-held2-{}", std::process::id()));
    let auth = dir.join("Xauthority");
    assert!(
        Server::on(&dir, &auth, x.n, false).is_none(),
        "a second server on :{} passed for up",
        x.n
    );
    // Two starts from one number at once (as two test processes can): each ends up with a server of its own.
    let n = unused(x.n + 1);
    let (a, b) = std::thread::scope(|s| {
        let a = s.spawn(|| Xvfb::start_from("racea", false, n, "xauth"));
        let b = s.spawn(|| Xvfb::start_from("raceb", false, n, "xauth"));
        (a.join().unwrap(), b.join().unwrap())
    });
    assert_ne!(a.n, b.n, "both on :{}", a.n);
    for (x, name) in [(&a, "a"), (&b, "b")] {
        assert_eq!(
            locked_by(x.n),
            Some(x.server.child.id() as i32),
            "{name}'s display :{} isn't its server's",
            x.n
        );
    }
}

/// A killed server's lock and socket are removed while they're its own, never those of a server that takes the
/// display meanwhile: another process's server tries to, between the check and the removal (`Server::kill`), and
/// finds the display still held.
#[test]
fn a_killed_servers_files_are_removed_and_never_anothers() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let mut x = Xvfb::start("killed");
    let n = x.n;
    let (dir, auth) = (&x.dir, &x.auth);
    let mut other = None;
    x.server.kill(|| other = Server::on(dir, auth, n, false));
    if let Some(o) = &other {
        let (held, listening) = (locked_by(n), Path::new(&socket(n)).exists());
        assert!(
            held == Some(o.child.id() as i32) && listening,
            "the files of the server that took :{n} removed (lock {held:?}, socket {listening})"
        );
    }
    assert!(
        other.is_none(),
        "a server took :{n} before the killed one's files were removed"
    );
    assert!(
        !Path::new(&lock(n)).exists() && !Path::new(&socket(n)).exists(),
        "the killed server's lock or socket left"
    );
}

/// A start that fails before its server is up (here its cookie's `xauth`) leaves no directory in /tmp.
#[test]
fn a_failed_start_leaves_no_directory_behind() {
    if skip() {
        return;
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let dir = std::env::temp_dir().join(format!("waarm64-agent-x11-noauth-{}", std::process::id()));
    let failed = std::panic::catch_unwind(|| Xvfb::start_from("noauth", false, 100, "false"));
    assert!(failed.is_err(), "the start didn't fail");
    assert!(!dir.exists(), "left in /tmp: {}", dir.display());
}
