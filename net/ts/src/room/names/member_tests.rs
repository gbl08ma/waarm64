//! A member's side of the registry against servers on a bus (their commands carried straight to each other, as
//! server_tests.rs does; room/tests/names.rs has the resolver through the fake DERP and relay), with a pretend Bitcoin.

use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};

use super::{
    entry::Kind,
    member::{Answer, IdsDone, IdsResult, KEPT_GRACE_REFRESH, KEPT_REFRESH, Member},
    server::{Cmd, Config, Input, MAX_BYTES, MAX_NAMES, Server, Title},
    testkit::{Bitcoin, DAY, params},
    wire::{AskMode, GetMode, Item, Msg, NameAsk, Question, Reply},
    zone::Zone,
};

const ROOM: &str = "member room";
const T: u64 = 1_800_000_000;

fn t(days_ago: u32) -> u32 {
    T as u32 - days_ago * DAY
}

fn record(item: &Item, asked: u64) -> Vec<u8> {
    let mut r = vec![1];
    r.extend_from_slice(&asked.to_le_bytes());
    r.extend(item.encode());
    r
}

/// A server with a title of its own (so it can serve), holding `items` too.
fn serving(b: &mut Bitcoin, seed: u8, items: &[&Item]) -> Server {
    let (key, item) = b.title(seed, &format!("server{seed}"), t(20), &[t(4)], [seed; 32]);
    let mut s = Server::new(
        ROOM,
        Config {
            params: params(),
            titles: vec![Title { key, item }],
            max_names: MAX_NAMES,
            max_bytes: MAX_BYTES,
        },
        T,
    );
    for it in items {
        assert!(s.load(&record(it, T), T));
    }
    s
}

/// Servers and one member: a datagram to a key reaches its owner; the member's question reaches the servers that are
/// up (servers' own questions reach nobody, so each is alone and serves).
struct Bus {
    s: Vec<Server>,
    keys: Vec<[u8; 32]>,
    up: Vec<bool>,
    /// Server `i` drops what the member sends it (it answered the question, then went quiet).
    mute: Vec<bool>,
    m: Member,
    mkey: [u8; 32],
    stored: BTreeMap<[u8; 32], Option<Vec<u8>>>,
    t0: Instant,
    now: Instant,
    /// The member's asks (mode, spread, shown, nonce) and the replies that reached it.
    asks: Vec<(AskMode, u8, [u8; 8], [u8; 16])>,
    /// When each of `asks` left, and the id it names.
    asked_at: Vec<(Instant, [u8; 32])>,
    replies: usize,
    /// The nonces of the replies that reached it, in order.
    reply_nonces: Vec<[u8; 16]>,
    /// Datagrams the member sent (a session's: none on a first lookup but a contest's or a fetch's).
    sends: usize,
    /// Server `i`'s replies reach the member this much later (a slow relay).
    delay: Vec<Duration>,
    delayed: Vec<(Instant, Reply)>,
    /// Replies an attacker sends under the member's reply tag as each `share` ask goes out, ahead of the servers'.
    junk: Vec<Reply>,
}

impl Bus {
    fn new(servers: Vec<Server>, m: Member) -> Bus {
        let now = Instant::now();
        let n = servers.len();
        let mut b = Bus {
            keys: (0..n)
                .map(|i| {
                    let mut k = [0x77; 32];
                    k[..8].copy_from_slice(&(i as u64 + 1).to_le_bytes());
                    k
                })
                .collect(),
            s: servers,
            up: vec![true; n],
            mute: vec![false; n],
            m,
            mkey: [0x99; 32],
            stored: BTreeMap::new(),
            t0: now,
            now,
            asks: Vec::new(),
            asked_at: Vec::new(),
            replies: 0,
            reply_nonces: Vec::new(),
            sends: 0,
            delay: vec![Duration::ZERO; n],
            delayed: Vec::new(),
            junk: Vec::new(),
        };
        for i in 0..n {
            let k = b.keys[i];
            b.s[i].start(k, now);
        }
        let mk = b.mkey;
        b.m.start(mk, now);
        b.m.ready(now);
        // Each server asks, nobody answers, and it serves from then on.
        b.advance(Duration::from_secs(3));
        assert!(b.s.iter().all(|s| s.synced));
        b
    }

    fn unix(&self) -> u64 {
        T + self.now.duration_since(self.t0).as_secs()
    }

    fn run(&mut self) {
        loop {
            let mut any = false;
            for i in 0..self.s.len() {
                while let Some(c) = self.s[i].poll() {
                    any = true;
                    self.carry_server(i, c);
                }
            }
            while let Some(c) = self.m.poll() {
                any = true;
                self.carry_member(c);
            }
            if !any {
                break;
            }
        }
    }

    fn carry_server(&mut self, i: usize, c: Cmd) {
        let (now, unix) = (self.now, self.unix());
        match c {
            Cmd::Send { to, data } if to == self.mkey && self.up[i] => {
                let from = self.keys[i];
                self.m.input(Input::Datagram { from, data }, now, unix);
            }
            // A reply through the relays: under the member's reply tag, to whoever subscribes.
            Cmd::Reply { to, data, .. } if to == self.mkey && self.up[i] => {
                self.replies += 1;
                let r = Reply::decode(&data).unwrap();
                self.reply_nonces.push(r.nonce);
                if self.delay[i] > Duration::ZERO {
                    self.delayed.push((now + self.delay[i], r));
                } else {
                    self.m.input(Input::Reply(r), now, unix);
                }
            }
            _ => {}
        }
    }

    fn carry_member(&mut self, c: Cmd) {
        let (now, unix, from) = (self.now, self.unix(), self.mkey);
        match c {
            Cmd::Publish { nonce, spread } => {
                for j in 0..self.s.len() {
                    if self.up[j] {
                        let q = Question {
                            key: from,
                            region: 0,
                            time: unix,
                            nonce,
                            spread,
                        };
                        self.s[j].input(Input::Question { q, region: 0 }, now, unix);
                    }
                }
            }
            Cmd::Ask {
                nonce,
                id,
                mode,
                spread,
                shown,
            } => {
                self.asks.push((mode, spread, shown, nonce));
                self.asked_at.push((now, id));
                if mode == AskMode::Share {
                    for mut r in self.junk.clone() {
                        r.nonce = nonce;
                        self.m.input(Input::Reply(r), now, unix);
                    }
                }
                for j in 0..self.s.len() {
                    if self.up[j] {
                        let ask = NameAsk {
                            key: from,
                            region: 0,
                            time: unix,
                            nonce,
                            id,
                            mode,
                            spread,
                            shown,
                        };
                        let via = [j as u8; 16];
                        self.s[j].input(
                            Input::Ask {
                                ask,
                                region: Some(0),
                                via,
                            },
                            now,
                            unix,
                        );
                    }
                }
            }
            Cmd::Send { to, data } => {
                self.sends += 1;
                if let Some(j) = self.keys.iter().position(|k| *k == to)
                    && self.up[j]
                    && !self.mute[j]
                {
                    self.s[j].input(Input::Datagram { from, data }, now, unix);
                }
            }
            Cmd::Forget(k) => self.m.input(Input::Gone(k), now, unix),
            Cmd::Store { id, record } => {
                self.stored.insert(id, record);
            }
            Cmd::Log(l) => eprintln!("member: {l}"),
            // Decision 4 as amended: servers ask an explorer and a calendar, members nothing.
            Cmd::Fetch { url, .. } => panic!("a member fetched {url}"),
            Cmd::Accept { .. }
            | Cmd::AcceptFrom { .. }
            | Cmd::CallBack { .. }
            | Cmd::Subscribe(_)
            | Cmd::Replies(_)
            | Cmd::Reply { .. }
            | Cmd::Served(..) => {}
        }
    }

    fn advance(&mut self, d: Duration) {
        let end = self.now + d;
        loop {
            self.run();
            let next = (self.s.iter().filter_map(Server::deadline))
                .chain(self.m.deadline())
                .chain(self.delayed.iter().map(|d| d.0))
                .min();
            match next {
                Some(t) if t <= end => {
                    self.now = t.max(self.now);
                    let (now, unix) = (self.now, self.unix());
                    for s in &mut self.s {
                        if s.deadline().is_some_and(|t| t <= now) {
                            s.tick(now, unix);
                        }
                    }
                    let (due, wait): (Vec<_>, Vec<_>) =
                        self.delayed.drain(..).partition(|d| d.0 <= now);
                    self.delayed = wait;
                    for (_, r) in due {
                        self.m.input(Input::Reply(r), now, unix);
                    }
                    if self.m.deadline().is_some_and(|t| t <= now) {
                        self.m.tick(now, unix);
                    }
                }
                _ => break,
            }
        }
        self.now = end;
        self.run();
    }

    /// The resolver's way: the query, then looked at again every 10 ms until it doesn't wait, for at most 4 s. The
    /// answer and how long it took.
    fn resolve(&mut self, full: &str) -> (Answer, Duration) {
        let start = self.now;
        let (now, unix) = (self.now, self.unix());
        let mut a = self.m.query(full, now, unix, true);
        while a == Answer::Wait && self.now - start < Duration::from_secs(4) {
            self.advance(Duration::from_millis(10));
            let (now, unix) = (self.now, self.unix());
            a = self.m.query(full, now, unix, false);
        }
        (a, self.now - start)
    }

    fn gets(&self) -> usize {
        self.m.stats.gets
    }

    /// The member's asks of one mode.
    fn asked(&self, mode: AskMode) -> usize {
        self.asks.iter().filter(|a| a.0 == mode).count()
    }
}

fn member() -> Member {
    Member::new(ROOM, params())
}

/// A title of `secret`'s for `name`, claimed `claim` days ago and renewed at `renewals`, pointing the name at `node`
/// and `git.<name>` at `git`.
fn title(
    b: &mut Bitcoin,
    secret: u8,
    name: &str,
    claim: u32,
    renewals: &[u32],
    node: [u8; 32],
    git: [u8; 32],
) -> Item {
    let key = b.key(secret, name);
    let mut run = vec![b.at(Kind::Claim, &key, name, [0; 32], t(claim))];
    for r in renewals {
        let prev = run.last().unwrap().id();
        run.push(b.at(Kind::Renew, &key, name, prev, t(*r)));
    }
    let zone = Zone::seal(
        &b.names,
        &key,
        name,
        1,
        &[(None, node), (Some("git"), git)],
        false,
    )
    .unwrap();
    b.item(name, &run, Some(zone))
}

/// A first lookup asks the room through the relays: no question, no session, no `get` (names.md "A member resolving a name"). What is kept
/// answers at once, and its refresh after 5 minutes goes through "who serves?" and `get`, never an ask.
#[test]
fn a_member_resolves_a_name_keeps_it_and_asks_again_after_five_minutes() {
    let mut b = Bitcoin::new(ROOM, 1);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let (s0, s1) = (serving(&mut b, 1, &[&alpha]), serving(&mut b, 2, &[&alpha]));
    let mut bus = Bus::new(vec![s0, s1], member());
    let (a, took) = bus.resolve("alpha");
    eprintln!(
        "a first lookup on the bus: {took:?}, {} asks, {} replies",
        bus.asks.len(),
        bus.replies
    );
    assert_eq!(a, Answer::Node([0xa1; 32]));
    assert_eq!(
        (
            bus.gets(),
            bus.m.stats.questions,
            bus.sends,
            bus.m.stats.fetches
        ),
        (0, 0, 0, 0),
        "no question, no session, no get"
    );
    assert!(bus.asked(AskMode::Share) >= 1);
    assert!(bus.m.servers().is_empty(), "no servers held");
    // A label under it: from what is kept, at once.
    let asks = bus.asks.len();
    assert_eq!(
        bus.resolve("git.alpha"),
        (Answer::Node([0xa2; 32]), Duration::ZERO)
    );
    assert_eq!(bus.resolve("www.alpha").0, Answer::Nx, "no slot opens");
    assert_eq!(bus.asks.len(), asks, "nothing asked");
    // Stored: a member made from the record answers at once, with no names client.
    let rec = bus.stored[&alpha.id].clone().unwrap();
    assert_eq!(rec[0], 3, "a member's record");
    let mut m = member();
    assert!(m.load(&rec, bus.unix()));
    assert!(!m.load(&record(&alpha, T), bus.unix()), "not a server's");
    assert_eq!(
        m.query("alpha", bus.now, bus.unix(), true),
        Answer::Node([0xa1; 32])
    );
    // Older than 5 minutes: answered at once, and asked again in the background, through servers "who serves?" found.
    bus.advance(Duration::from_secs(KEPT_REFRESH + 1));
    assert_eq!(
        bus.resolve("alpha"),
        (Answer::Node([0xa1; 32]), Duration::ZERO)
    );
    bus.advance(Duration::from_secs(2));
    assert_eq!(bus.gets(), 2, "asked again: a get to each server");
    assert_eq!(bus.m.stats.questions, 1);
    assert_eq!(bus.asks.len(), asks, "a refresh sends no ask");
}

/// A name nobody holds: the replies say none, so NXDOMAIN, remembered for a minute; asked again after it (a lookup of
/// a name the member doesn't keep), and remembered twice as long each time while it stays unknown, to 10 minutes.
#[test]
fn a_name_nobody_holds_is_nxdomain_remembered_and_doubling() {
    let mut b = Bitcoin::new(ROOM, 2);
    let (s0, s1) = (serving(&mut b, 1, &[]), serving(&mut b, 2, &[]));
    let mut bus = Bus::new(vec![s0, s1], member());
    let (a, took) = bus.resolve("nobody");
    assert_eq!(a, Answer::Nx);
    assert!(took < Duration::from_secs(2), "{took:?}");
    assert!(bus.replies >= 1, "the replies said none");
    let mut asks = bus.asks.len();
    for (k, wait) in [60u64, 120, 240, 480, 600, 600].into_iter().enumerate() {
        bus.advance(Duration::from_secs(wait - 2));
        assert_eq!(bus.resolve("nobody"), (Answer::Nx, Duration::ZERO), "{k}");
        assert_eq!(bus.asks.len(), asks, "{k}: within {wait} s, nothing asked");
        bus.advance(Duration::from_secs(3));
        assert_eq!(bus.resolve("nobody").0, Answer::Nx, "{k}");
        assert!(bus.asks.len() > asks, "{k}: past {wait} s, asked again");
        asks = bus.asks.len();
    }
}

#[test]
fn one_server_saying_none_and_the_other_holding_it_the_answer_stands() {
    let mut b = Bitcoin::new(ROOM, 3);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let mut liar = serving(&mut b, 1, &[]);
    liar.refuse.insert(alpha.id);
    let honest = serving(&mut b, 2, &[&alpha]);
    let mut bus = Bus::new(vec![liar, honest], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
}

#[test]
fn reserved_and_ill_formed_names_ask_nothing() {
    let mut b = Bitcoin::new(ROOM, 4);
    let s0 = serving(&mut b, 1, &[]);
    let mut bus = Bus::new(vec![s0], member());
    for n in [
        "wpad",
        "com",
        "de",
        "localhost",
        "a.b.alpha",
        "-x",
        "xn--abc",
        "Alpha_",
    ] {
        assert_eq!(bus.resolve(n), (Answer::Nx, Duration::ZERO), "{n}");
    }
    assert_eq!((bus.m.stats.questions, bus.gets()), (0, 0));
}

/// The member kept the owner's chain; the room forgot it (a reset) and an impostor registered the name since: its
/// younger chain, shown by both servers, doesn't replace what is kept, even after `history`.
#[test]
fn a_kept_name_isnt_replaced_by_a_younger_chain() {
    let mut b = Bitcoin::new(ROOM, 5);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let fake = title(&mut b, 66, "alpha", 2, &[], [0x66; 32], [0x66; 32]);
    let (s0, s1) = (serving(&mut b, 1, &[&alpha]), serving(&mut b, 2, &[&alpha]));
    let mut bus = Bus::new(vec![s0, s1], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    let kept = bus.m.kept[&alpha.id].clone();
    // The reset: new servers that hold only the impostor's chain.
    let (s2, s3) = (serving(&mut b, 3, &[&fake]), serving(&mut b, 4, &[&fake]));
    let mut m = std::mem::replace(&mut bus.m, member());
    m.stop(); // its names client closed: the servers it held are gone
    let mut bus = Bus::new(vec![s2, s3], m);
    bus.advance(Duration::from_secs(KEPT_REFRESH + 1));
    assert_eq!(
        bus.resolve("alpha").0,
        Answer::Node([0xa1; 32]),
        "answered from what is kept"
    );
    bus.advance(Duration::from_secs(2));
    assert!(bus.m.stats.histories >= 2, "the contest asked for history");
    assert_eq!(bus.m.kept[&alpha.id].kept, kept.kept, "what is kept stands");
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    // A member that never knew the name takes the impostor: what the protocol can't help (names.md "What it
    // does not give").
    let mut fresh = Bus::new(vec![serving(&mut b, 5, &[&fake])], member());
    assert_eq!(fresh.resolve("alpha").0, Answer::Node([0x66; 32]));
}

/// Review 3's finding 1: a first lookup that saw one owner key kept only its last entry (a renewal 4 days back), so
/// an impostor's back-order claimed 10 days ago, after the owner's claim but before that renewal, looked older. Shown
/// alone by both servers of a refresh (junk registrations drawn, or a reset), it replaced the owner. What is kept now
/// knows its earliest time wasn't verified from a claim: another key never replaces it on seniority alone.
#[test]
fn a_back_order_doesnt_replace_a_kept_name_whose_claim_wasnt_seen() {
    let mut b = Bitcoin::new(ROOM, 47);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let fake = title(&mut b, 66, "alpha", 10, &[], [0x66; 32], [0x66; 32]);
    let (s0, s1) = (serving(&mut b, 1, &[&alpha]), serving(&mut b, 2, &[&alpha]));
    let mut bus = Bus::new(vec![s0, s1], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    let kept = bus.m.kept[&alpha.id].clone();
    assert_eq!(
        kept.kept.earliest,
        t(4),
        "a first lookup sees the last entry"
    );
    assert!(!kept.kept.whole, "not from a claim");
    // Stored and loaded back: still not from a claim.
    let rec = bus.stored[&alpha.id].clone().unwrap();
    let mut m = member();
    assert!(m.load(&rec, bus.unix()));
    assert!(!m.kept[&alpha.id].kept.whole);
    // Both servers of the refresh hold only the impostor's chain.
    let (s2, s3) = (serving(&mut b, 3, &[&fake]), serving(&mut b, 4, &[&fake]));
    let mut m = std::mem::replace(&mut bus.m, member());
    m.stop();
    let mut bus = Bus::new(vec![s2, s3], m);
    bus.advance(Duration::from_secs(KEPT_REFRESH + 1));
    bus.resolve("alpha");
    bus.advance(Duration::from_secs(2));
    assert!(bus.m.stats.histories >= 2, "contested: history asked");
    assert_eq!(
        bus.resolve("alpha").0,
        Answer::Node([0xa1; 32]),
        "the owner stands"
    );
    assert_eq!(bus.m.kept[&alpha.id].kept, kept.kept, "what is kept stands");
    // A refresh whose servers show the owner's run too: its claim is seen, and the earliest time is the claim's.
    let (s4, s5) = (serving(&mut b, 5, &[&alpha]), serving(&mut b, 6, &[&fake]));
    let mut m = std::mem::replace(&mut bus.m, member());
    m.stop();
    let mut bus = Bus::new(vec![s4, s5], m);
    bus.advance(Duration::from_secs(2 * KEPT_REFRESH + 30)); // a new bus's clock starts again at T
    bus.resolve("alpha");
    bus.advance(Duration::from_secs(2));
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    let k = &bus.m.kept[&alpha.id].kept;
    assert_eq!((k.earliest, k.whole), (t(20), true), "the owner's run seen");
}

/// One server lost the name, the other shows a younger chain against what the member keeps: the one answer isn't
/// trusted against it.
#[test]
fn one_servers_answer_isnt_trusted_against_a_contesting_kept_chain() {
    let mut b = Bitcoin::new(ROOM, 6);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let fake = title(&mut b, 66, "alpha", 2, &[], [0x66; 32], [0x66; 32]);
    let (s0, s1) = (serving(&mut b, 1, &[&alpha]), serving(&mut b, 2, &[&alpha]));
    let mut bus = Bus::new(vec![s0, s1], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    let (s2, s3) = (serving(&mut b, 3, &[]), serving(&mut b, 4, &[&fake]));
    let mut m = std::mem::replace(&mut bus.m, member());
    m.stop(); // its names client closed: the servers it held are gone
    let mut bus = Bus::new(vec![s2, s3], m);
    bus.advance(Duration::from_secs(KEPT_REFRESH + 1));
    bus.resolve("alpha");
    bus.advance(Duration::from_secs(2));
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    assert_eq!(
        bus.m.kept[&alpha.id].zone.as_ref().unwrap().owner,
        alpha.zone.as_ref().unwrap().owner
    );
}

/// The servers disagree: one holds the owner's chain, the other (which never got it) an impostor's claimed before the
/// owner's last renewal. Their last entries alone would pick the impostor: two owner keys are a contest, each key's
/// run fetched through a session (the earliest `since` first), and the owner's run of twenty days wins.
#[test]
fn servers_that_disagree_run_a_contest_and_the_owner_wins() {
    let mut b = Bitcoin::new(ROOM, 7);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let fake = title(&mut b, 66, "alpha", 10, &[], [0x66; 32], [0x66; 32]);
    let (s0, s1) = (serving(&mut b, 1, &[&alpha]), serving(&mut b, 2, &[&fake]));
    let mut bus = Bus::new(vec![s0, s1], member());
    let (a, took) = bus.resolve("alpha");
    eprintln!(
        "a contested first lookup: {took:?}, {} fetches",
        bus.m.stats.fetches
    );
    assert_eq!(a, Answer::Node([0xa1; 32]));
    assert_eq!(bus.m.stats.contests, 1);
    assert_eq!(bus.m.stats.fetches, 2, "each key's run, at once");
    assert!(bus.sends > 0, "a session for the fetch");
    assert_eq!(
        bus.m.kept[&alpha.id].kept.earliest,
        t(20),
        "the run's start is what is kept"
    );
}

/// Liars about `since`: servers holding an impostor's young chain claim it is older than the owner's. Each costs a
/// fetch, and loses: its run shows its real age.
#[test]
fn liars_since_cost_a_fetch_each_and_lose() {
    let mut b = Bitcoin::new(ROOM, 15);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let mut servers = vec![serving(&mut b, 1, &[&alpha])];
    // More liars than a contest fetches at once: the owner's run comes only once theirs are checked.
    for k in 0..10u8 {
        let fake = title(&mut b, 70 + k, "alpha", 2, &[], [0x66; 32], [0x66; 32]);
        let mut s = serving(&mut b, 10 + k, &[&fake]);
        s.lie_since = Some(t(300) + k as u32);
        servers.push(s);
    }
    let mut bus = Bus::new(servers, member());
    let (a, took) = bus.resolve("alpha");
    eprintln!("ten liars: {took:?}, {} fetches", bus.m.stats.fetches);
    assert_eq!(a, Answer::Node([0xa1; 32]));
    assert_eq!(bus.m.stats.fetches, 11, "each liar, then the owner's");
    assert_eq!(bus.m.kept[&alpha.id].kept.earliest, t(20));
}

/// In a room of two servers a member holds both ("who serves?", for the dialog's check here): a round that brings one
/// answer widens once more.
#[test]
fn a_member_holds_two_servers_where_the_room_has_two() {
    let mut b = Bitcoin::new(ROOM, 14);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let (s0, s1) = (serving(&mut b, 1, &[&alpha]), serving(&mut b, 2, &[&alpha]));
    let mut bus = Bus::new(vec![s0, s1], member());
    for k in 0..16 {
        // A new names client each time (a new key), as after the member's closed for idling.
        bus.m.stop();
        bus.mkey = [0x40 + k as u8; 32];
        let (mk, now) = (bus.mkey, bus.now);
        bus.m.start(mk, now);
        bus.m.ready(now);
        bus.m.ids(7, now);
        bus.advance(Duration::from_secs(3));
        assert_eq!(bus.m.servers().len(), 2, "question {k}");
    }
    assert!(
        bus.asks.is_empty(),
        "the dialog's check never asks the room"
    );
}

/// A renewal and a zone change reach a member at its next look after 5 minutes.
#[test]
fn a_renewal_and_a_zone_change_show_one_query_late() {
    let mut b = Bitcoin::new(ROOM, 8);
    let key = b.key(1, "alpha");
    let claim = b.at(Kind::Claim, &key, "alpha", [0; 32], t(20));
    let zone1 = Zone::seal(&b.names, &key, "alpha", 1, &[(None, [0xa1; 32])], false).unwrap();
    let v1 = b.item("alpha", std::slice::from_ref(&claim), Some(zone1));
    let renew = b.at(Kind::Renew, &key, "alpha", claim.id(), t(1));
    let zone2 = Zone::seal(&b.names, &key, "alpha", 2, &[(None, [0xb2; 32])], false).unwrap();
    let v2 = b.item("alpha", &[claim.clone(), renew.clone()], Some(zone2));
    let (s0, s1) = (serving(&mut b, 1, &[&v1]), serving(&mut b, 2, &[&v1]));
    let mut bus = Bus::new(vec![s0, s1], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    // The servers now hold the renewal and the new zone.
    let (s2, s3) = (serving(&mut b, 3, &[&v2]), serving(&mut b, 4, &[&v2]));
    let mut m = std::mem::replace(&mut bus.m, member());
    m.stop(); // its names client closed: the servers it held are gone
    let mut bus = Bus::new(vec![s2, s3], m);
    assert_eq!(
        bus.resolve("alpha").0,
        Answer::Node([0xa1; 32]),
        "fresh: what is kept"
    );
    bus.advance(Duration::from_secs(KEPT_REFRESH + 1));
    assert_eq!(
        bus.resolve("alpha").0,
        Answer::Node([0xa1; 32]),
        "the one query late"
    );
    bus.advance(Duration::from_secs(2));
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xb2; 32]));
    let k = &bus.m.kept[&v1.id];
    assert_eq!(
        k.last.id(),
        renew.id(),
        "the renewal continues what is kept"
    );
    assert_eq!(k.kept.earliest, t(20));
    assert_eq!(bus.m.stats.histories, 0, "a continuation needs no history");
}

/// Nobody serves: the query waits 2.5 s (silence through the last round), then SERVFAIL, and "who serves?" is asked
/// (NAMES2 loops 5, 5b); asked again at once, the query waits for it, and nobody answers within 2.5 s: NXDOMAIN;
/// remembered 30 s, doubling; a server that appears is found at the next lookup after the memory.
#[test]
fn with_nobody_serving_nxdomain_is_remembered_and_doubles_until_a_server_appears() {
    let mut b = Bitcoin::new(ROOM, 9);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let s0 = serving(&mut b, 1, &[&alpha]);
    let mut bus = Bus::new(vec![s0], member());
    bus.up[0] = false;
    for (k, want) in [Answer::ServFail, Answer::Nx].into_iter().enumerate() {
        let (a, took) = bus.resolve("alpha");
        assert_eq!(a, want, "{k}");
        assert!(
            (Duration::from_millis(2400)..Duration::from_millis(2700)).contains(&took),
            "{k}: {took:?}"
        );
    }
    assert_eq!(bus.m.stats.nobody, 1);
    assert_eq!(bus.asked(AskMode::Share), 6, "three rounds each");
    bus.advance(Duration::from_secs(20));
    assert_eq!(
        bus.resolve("alpha"),
        (Answer::Nx, Duration::ZERO),
        "remembered"
    );
    assert_eq!(bus.asks.len(), 6, "nothing asked meanwhile");
    // Asked again after 30 s: the silence SERVFAIL, "who serves?" asked again, and nobody (NAMES2 loop 5b).
    bus.advance(Duration::from_secs(10));
    assert_eq!(bus.resolve("alpha").0, Answer::ServFail);
    assert_eq!(bus.resolve("alpha").0, Answer::Nx);
    assert_eq!(bus.m.stats.nobody, 2, "asked again after 30 s");
    assert_eq!(bus.m.stats.questions, 2, "one question each time");
    bus.advance(Duration::from_secs(40));
    assert_eq!(
        bus.resolve("alpha"),
        (Answer::Nx, Duration::ZERO),
        "now 60 s"
    );
    // The server appears; the guest keeps asking every 2 s: found once the memory is over.
    bus.up[0] = true;
    let start = bus.now;
    loop {
        let (a, _) = bus.resolve("alpha");
        if a == Answer::Node([0xa1; 32]) {
            break;
        }
        assert!(
            bus.now - start < Duration::from_secs(60),
            "found within the memory"
        );
        bus.advance(Duration::from_secs(2));
    }
    eprintln!("a server that appeared found in {:?}", bus.now - start);
    assert!(bus.m.nobody_until().is_none(), "an answer resets it");
}

/// A server that answers the question but never a refresh's `get`: the kept name answers throughout; the server is
/// let go, and the next refresh asks again.
#[test]
fn a_server_that_answers_nothing_is_let_go() {
    let mut b = Bitcoin::new(ROOM, 10);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let s0 = serving(&mut b, 1, &[&alpha]);
    let mut bus = Bus::new(vec![s0], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    bus.mute[0] = true;
    bus.advance(Duration::from_secs(KEPT_REFRESH + 1));
    assert_eq!(
        bus.resolve("alpha"),
        (Answer::Node([0xa1; 32]), Duration::ZERO)
    );
    bus.advance(Duration::from_secs(20));
    assert!(bus.m.servers().is_empty(), "let go");
    let checked = bus.m.kept[&alpha.id].checked;
    bus.mute[0] = false;
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    bus.advance(Duration::from_secs(3));
    assert!(bus.m.kept[&alpha.id].checked > checked, "confirmed again");
}

/// The dialog's check: every id under one first byte, from each server; not counted as asked.
#[test]
fn ids_by_first_byte() {
    let mut b = Bitcoin::new(ROOM, 11);
    let items: Vec<Item> = (0..40)
        .map(|k| {
            title(
                &mut b,
                k as u8 + 1,
                &format!("name{k}"),
                20,
                &[4],
                [k as u8; 32],
                [0; 32],
            )
        })
        .collect();
    let refs: Vec<&Item> = items.iter().collect();
    let s0 = serving(&mut b, 1, &refs);
    let asked: Vec<u64> = refs
        .iter()
        .map(|i| s0.reg.get(&i.id).unwrap().asked)
        .collect();
    let mut bus = Bus::new(vec![s0], member());
    let first = items[7].id[0];
    let now = bus.now;
    bus.m.ids(first, now);
    bus.advance(Duration::from_secs(4));
    let expect: BTreeSet<[u8; 32]> = items
        .iter()
        .map(|i| i.id)
        .filter(|i| i[0] == first)
        .collect();
    let got = &bus.m.ids_answers[&first];
    assert_eq!(got.keys().copied().collect::<BTreeSet<_>>(), expect);
    // Each with until when its owner holds it: claimed 20 days ago, renewed 4 days ago, so a term and the grace after
    // the renewal, in the future.
    let unix = bus.unix();
    for (id, until) in got {
        assert!(*until > unix, "{} held until {until}, now {unix}", id[0]);
    }
    // The answer as it came, for the page (a publisher's `names-ids` event).
    let done: Vec<_> = bus.m.ids_done.drain(..).collect();
    assert_eq!(done.len(), 1, "one server, one answer");
    assert!(matches!(&done[0].result, IdsResult::Ids(v) if v.len() == expect.len()));
    assert_eq!(done[0].first, first);
    let after: Vec<u64> = refs
        .iter()
        .map(|i| bus.s[0].reg.get(&i.id).unwrap().asked)
        .collect();
    assert_eq!(asked, after, "an ids check isn't a name asked for");
    // One first byte, never every id at once (the user's decision, 2026-11-17: the dialog asks one byte a press of
    // Register, so nothing on the wire asks for the whole registry) and never the id.
    for n in [0usize, 2, 32] {
        let m = Msg::Get {
            mode: GetMode::Ids,
            id: vec![first; n],
            zone: (0, [0; 4]),
            held: vec![],
        };
        assert!(
            Msg::decode(&m.encode(1)).is_err(),
            "an ids get of {n} bytes"
        );
    }
}

/// The dialog's check with nobody serving: nobody can say, as an answer of its own.
#[test]
fn ids_with_nobody_serving() {
    let mut b = Bitcoin::new(ROOM, 12);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let s0 = serving(&mut b, 1, &[&alpha]);
    let mut bus = Bus::new(vec![s0], member());
    bus.up[0] = false;
    let now = bus.now;
    bus.m.ids(7, now);
    bus.advance(Duration::from_secs(4));
    let done: Vec<_> = bus.m.ids_done.drain(..).collect();
    assert_eq!(
        done,
        [IdsDone {
            first: 7,
            server: None,
            result: IdsResult::Nobody
        }]
    );
}

/// A server's answer that doesn't hold up is refused: here a zone whose signature was altered (in the server's
/// registry, as a lying server would send it).
#[test]
fn a_forged_answer_is_refused() {
    let mut b = Bitcoin::new(ROOM, 12);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let mut forged = alpha.zone.clone().unwrap();
    forged.sig[0] ^= 1;
    let mut s0 = serving(&mut b, 1, &[&alpha]);
    s0.reg.items.get_mut(&alpha.id).unwrap().zone = Some(forged);
    let mut bus = Bus::new(vec![s0], member());
    assert_ne!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    assert!(bus.m.stats.refused >= 1, "the forged zone refused");
    assert!(!bus.m.kept.contains_key(&alpha.id));
}

/// The module runs on production's parameters (no configuration chooses others): a title made on the tests' pretend
/// Bitcoin is refused under them (its headers are under the floor). Only a `test-params` build runs on others.
#[cfg(not(feature = "test-params"))]
#[test]
fn the_module_runs_on_production_parameters() {
    use super::{Invalid, Params, entry::Stamped, testkit::LATE};
    assert_eq!(Params::BUILT, Params::PRODUCTION);
    assert_eq!(Params::BUILT.label(), "production");
    assert_eq!(Params::TEST.label(), "test");
    let mut b = Bitcoin::new(ROOM, 13);
    let key = b.key(1, "alpha");
    let s = b.at(Kind::Claim, &key, "alpha", [0; 32], t(20));
    let mut pow = super::entry::Pow::new(&Params::BUILT);
    // The tests' proof of work is short of production's, and their headers under its floor.
    let r = Stamped::check(s.entry.clone(), &b.names, &mut pow);
    assert_eq!(r, Err(Invalid::Work));
    let a = s.anchor().unwrap();
    let mut bare = Stamped::trusted(s.entry.clone(), None, None);
    assert_eq!(
        bare.offer_anchor(a.anchor.clone(), a.header, &Params::BUILT, LATE),
        Err(Invalid::HeaderFloor)
    );
}

// ---- Review 1's findings (NAMES-REVIEW-1.md, deleted once all were fixed: git history has it) ----

/// A server the tests play by hand: its names client's key, the live name it serves with, its transfers.
struct Fake {
    key: [u8; 32],
    sk: k256::schnorr::SigningKey,
    /// Its title's whole run, which it serves.
    entries: Vec<super::wire::WireEntry>,
    /// It serves a question's round whose `spread` is this or less.
    spread: u8,
    /// It serves only rounds whose share its owner key falls outside of (as no honest server does).
    outside: bool,
    xf: super::wire::Transfers,
}

impl Fake {
    fn new(b: &mut Bitcoin, secret: u8, key: [u8; 32], spread: u8) -> Fake {
        let name = format!("fake{secret}");
        let sk = b.key(secret, &name);
        let it = title(b, secret, &name, 20, &[4], [secret; 32], [secret; 32]);
        Fake {
            key,
            sk,
            entries: vec![it.entries.last().unwrap().clone()],
            spread,
            outside: false,
            xf: Default::default(),
        }
    }

    fn owner(&self) -> [u8; 32] {
        self.entries[0].entry.owner
    }

    /// Its answer's rank for `nonce`.
    fn rank(&self, nonce: &[u8; 16]) -> u128 {
        super::server::rank(&super::server::share_hash(nonce, &self.owner()))
    }
}

/// A member and fake servers, its commands carried by hand; `answer(fake, get)` answers the member's requests. Runs
/// for `d`; each call into the member is passed to `watch` after it returns. The publishes seen, (time, spread).
fn drive(
    b: &Bitcoin,
    m: &mut Member,
    fakes: &mut [Fake],
    d: Duration,
    query: &str,
    answer: &mut dyn FnMut(usize, &super::wire::Msg) -> Option<super::wire::Msg>,
    watch: &mut dyn FnMut(&Member),
) -> Vec<(Duration, u8)> {
    use super::wire::Msg;
    let t0 = Instant::now();
    let mkey = [0x99; 32];
    let mut now = t0;
    let unix = |now: Instant| T + now.duration_since(t0).as_secs();
    m.start(mkey, now);
    m.ready(now);
    // No name: the dialog's check, which asks "who serves?" (a first lookup asks the room instead).
    if query.is_empty() {
        m.ids(7, now);
    } else {
        m.query(query, now, unix(now), true);
    }
    watch(m);
    let mut published = Vec::new();
    while now < t0 + d {
        let mut moved = false;
        while let Some(c) = m.poll() {
            moved = true;
            match c {
                Cmd::Publish { nonce, spread } => {
                    published.push((now - t0, spread));
                    let off = |f: &Fake| !super::server::in_share(f.rank(&nonce), spread);
                    for f in fakes
                        .iter_mut()
                        .filter(|f| spread <= f.spread && (!f.outside || off(f)))
                    {
                        let h = super::entry::tagged(
                            "waarm64/names/serve",
                            &[&b.names.value, &nonce, &f.key],
                        );
                        let s = Msg::Serve {
                            nonce,
                            entries: f.entries.clone(),
                            sig: super::entry::sign(&f.sk, &h),
                        };
                        f.xf.send(mkey, &s.encode(0), now);
                    }
                }
                Cmd::Send { to, data } => {
                    if let Some(i) = fakes.iter().position(|f| f.key == to)
                        && let Some((xid, p)) = fakes[i].xf.input(mkey, &data, now)
                        && let Some(a) = answer(i, &Msg::decode(&p).unwrap().0)
                    {
                        fakes[i].xf.send(mkey, &a.encode(xid), now);
                    }
                }
                Cmd::Forget(k) => {
                    m.input(Input::Gone(k), now, unix(now));
                    watch(m);
                }
                _ => {}
            }
        }
        for f in fakes.iter_mut() {
            for (_, d) in std::mem::take(&mut f.xf.out) {
                moved = true;
                m.input(
                    Input::Datagram {
                        from: f.key,
                        data: d,
                    },
                    now,
                    unix(now),
                );
                watch(m);
            }
        }
        if !moved {
            now = m
                .deadline()
                .map_or(now + Duration::from_millis(50), |t| t.max(now));
            m.tick(now, unix(now));
            if !query.is_empty() {
                m.query(query, now, unix(now), false);
            }
            watch(m);
        }
    }
    published
}

/// A `serve` from outside the share of every round sent so far doesn't count: the rounds go on as if none came.
#[test]
fn a_serve_outside_the_share_sent_isnt_counted() {
    let mut b = Bitcoin::new(ROOM, 30);
    // Fakes that serve the first round only if their owner key falls outside its share.
    let mut fakes: Vec<Fake> = (0..4)
        .map(|k| Fake::new(&mut b, 40 + k, [0x30 + k; 32], 6))
        .collect();
    for f in &mut fakes {
        f.outside = true;
    }
    let mut m = member();
    let published = drive(
        &b,
        &mut m,
        &mut fakes,
        Duration::from_millis(600),
        "",
        &mut |_, _| None,
        &mut |_| {},
    );
    assert_eq!(published[0].1, 6);
    assert_eq!(
        published.get(1).map(|p| p.1),
        Some(3),
        "the second round as usual, not everyone at once after an answer: {published:?}"
    );
}

type Keys = Vec<[u8; 32]>;

/// Two honest servers and an attacker's registration answering from two names-client keys ground (after it saw the
/// nonce) to hash below both honest servers' keys; the registration ranking `first` or last by its owner key's hash
/// among the three. The servers the member holds, the honest servers' keys and the attacker's.
fn many_keys(first: bool) -> (Keys, Keys, Keys) {
    let mut b = Bitcoin::new(ROOM, 31);
    let pool: Vec<Fake> = (0..3u8)
        .map(|k| Fake::new(&mut b, 100 + k, [0x61; 32], 0))
        .collect();
    let mut m = member();
    // The member asks; the attacker sees the nonce (here: the last round's).
    let mut nonce = None;
    let mut now = Instant::now();
    m.start([0x99; 32], now);
    m.ready(now);
    m.ids(7, now);
    loop {
        while let Some(c) = m.poll() {
            if let Cmd::Publish {
                nonce: n,
                spread: 0,
            } = c
            {
                nonce = Some(n);
            }
        }
        if nonce.is_some() {
            break;
        }
        now = m.deadline().unwrap_or(now + Duration::from_millis(50));
        m.tick(now, T);
    }
    let nonce = nonce.unwrap();
    // Three registrations by their owner key's hash for this nonce: the attacker's the first or the last.
    let mut pool = pool;
    pool.sort_by_key(|f| f.rank(&nonce));
    let a = if first {
        pool.remove(0)
    } else {
        pool.remove(2)
    };
    let mut fakes = pool;
    fakes[0].key = [0x51; 32];
    fakes[1].key = [0x52; 32];
    let below = super::server::share_hash(&nonce, &fakes[0].key)
        .min(super::server::share_hash(&nonce, &fakes[1].key));
    let mut ground = Vec::new();
    for k in 0u64.. {
        let mut key = [0x62; 32];
        key[..8].copy_from_slice(&k.to_le_bytes());
        if super::server::share_hash(&nonce, &key) < below {
            ground.push(key);
            if ground.len() == 2 {
                break;
            }
        }
        assert!(k < 1 << 24, "grinding");
    }
    for key in &ground {
        fakes.push(Fake {
            key: *key,
            sk: a.sk.clone(),
            entries: a.entries.clone(),
            spread: 0,
            outside: false,
            xf: Default::default(),
        });
    }
    // The serves for that nonce, to the member still asking: the attacker's first.
    let mkey = [0x99; 32];
    for f in fakes.iter_mut().rev() {
        let h = super::entry::tagged("waarm64/names/serve", &[&b.names.value, &nonce, &f.key]);
        let s = super::wire::Msg::Serve {
            nonce,
            entries: f.entries.clone(),
            sig: super::entry::sign(&f.sk, &h),
        };
        f.xf.send(mkey, &s.encode(0), now);
        for (_, d) in std::mem::take(&mut f.xf.out) {
            m.input(
                Input::Datagram {
                    from: f.key,
                    data: d,
                },
                now,
                T,
            );
        }
    }
    m.tick(now + Duration::from_secs(1), T);
    (
        m.servers().to_vec(),
        vec![fakes[0].key, fakes[1].key],
        ground,
    )
}

/// Keys ground for a low hash win nothing (the choice goes by the owner key served with): a registration that ranks
/// last isn't held.
#[test]
fn keys_ground_for_a_low_hash_win_nothing() {
    let (mut held, mut honest, _) = many_keys(false);
    held.sort();
    honest.sort();
    assert_eq!(held, honest, "the honest servers are held");
}

/// One registration answering from many keys counts once: ranking first, it takes one place, not both.
#[test]
fn one_name_answering_from_many_keys_counts_once() {
    let (held, honest, attacker) = many_keys(true);
    assert_eq!(held.len(), 2);
    assert_eq!(
        held.iter().filter(|k| attacker.contains(k)).count(),
        1,
        "{held:?}"
    );
    assert_eq!(held.iter().filter(|k| honest.contains(k)).count(), 1);
}

/// A `history` answer of one long chain's entries, each many times over: each entry is checked once, and a turn checks
/// a slice (the room's worker isn't stalled).
#[test]
fn a_history_is_checked_once_an_entry_in_slices() {
    let mut b = Bitcoin::new(ROOM, 32);
    // What the member keeps: alpha's owner.
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let last = alpha.entries.last().unwrap().clone();
    let mut rec = vec![3u8];
    rec.extend_from_slice(&t(20).to_le_bytes());
    rec.push(1); // the claim's time
    rec.extend_from_slice(&(T - KEPT_REFRESH - 10).to_le_bytes()); // checked a while ago: asked again
    rec.extend(
        Item {
            id: alpha.id,
            entries: vec![last],
            zone: alpha.zone.clone(),
        }
        .encode(),
    );
    let mut m = member();
    assert!(m.load(&rec, T));
    // A fake server contests it with an impostor's renewal, then shows a long run, 50 copies of each entry.
    let renewals: Vec<u32> = (1..20).map(|k| 400 - 20 * k).collect();
    let long = title(&mut b, 66, "alpha", 400, &renewals, [0x66; 32], [0x66; 32]);
    let mut fakes = vec![Fake::new(&mut b, 70, [0x71; 32], 6)];
    let (owner_answer, history) = {
        let mut o = long.clone();
        o.entries = vec![long.entries.last().unwrap().clone()];
        let mut h = long.clone();
        h.entries = (0..50).flat_map(|_| long.entries.clone()).collect();
        (o, h)
    };
    assert!(history.entries.len() <= super::wire::MAX_ENTRIES);
    let (mut most, mut before) = (0usize, 0usize);
    drive(
        &b,
        &mut m,
        &mut fakes,
        Duration::from_secs(KEPT_REFRESH + 20),
        "alpha",
        &mut |_, msg| match msg {
            super::wire::Msg::Get { mode, .. } => Some(super::wire::Msg::Items(vec![if *mode
                == super::wire::GetMode::History
            {
                history.clone()
            } else {
                owner_answer.clone()
            }])),
            _ => None,
        },
        &mut |m| {
            most = most.max(m.stats.checked - before);
            before = m.stats.checked;
        },
    );
    assert!(m.stats.histories >= 1, "asked for history");
    assert!(m.stats.checked <= 2 * 20 + 4, "{} checked", m.stats.checked);
    assert!(most <= 6, "{most} entries checked in one turn");
}

/// Review 2's finding 5: a release the servers hold ends what a member keeps (the servers show it, continuing the
/// kept last entry), and the name's next owner is taken then.
#[test]
fn a_release_ends_a_kept_name_and_its_next_owner_is_taken() {
    let mut b = Bitcoin::new(ROOM, 41);
    let key = b.key(1, "alpha");
    let claim = b.at(Kind::Claim, &key, "alpha", [0; 32], t(20));
    let renew = b.at(Kind::Renew, &key, "alpha", claim.id(), t(4));
    let zone = Zone::seal(&b.names, &key, "alpha", 1, &[(None, [0xa1; 32])], false).unwrap();
    let alpha = b.item("alpha", &[claim.clone(), renew.clone()], Some(zone));
    let (s0, s1) = (serving(&mut b, 1, &[&alpha]), serving(&mut b, 2, &[&alpha]));
    let mut bus = Bus::new(vec![s0, s1], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    // The owner lets it go: both servers hold the release.
    let release = b.at(Kind::Release, &key, "alpha", renew.id(), t(1));
    let gone = b.item("alpha", &[claim, renew, release], None);
    let unix = bus.unix();
    for s in &mut bus.s {
        assert!(s.load(&record(&gone, unix), unix));
    }
    bus.advance(Duration::from_secs(KEPT_REFRESH + 1));
    bus.resolve("alpha"); // from what is kept, asked again in the background
    bus.advance(Duration::from_secs(2));
    assert_eq!(bus.resolve("alpha").0, Answer::Nx, "released: kept no more");
    assert!(!bus.m.kept.contains_key(&alpha.id));
    // Someone registers it: both servers hold the new claim, and the member takes it.
    let newcomer = title(&mut b, 9, "alpha", 0, &[], [0x99; 32], [0x99; 32]);
    let unix = bus.unix();
    for s in &mut bus.s {
        assert!(s.load(&record(&newcomer, unix), unix));
    }
    bus.advance(Duration::from_secs(61));
    assert_eq!(
        bus.resolve("alpha").0,
        Answer::Node([0x99; 32]),
        "the next owner"
    );
}

/// Review 2's finding 9: a refresh whose answers are being checked (its `asked` emptied) isn't asked again by whatever
/// else sends: stray owner answers would fill the `history` lookup it may start, deciding it on last entries.
#[test]
fn a_lookup_being_checked_isnt_asked_again() {
    let mut b = Bitcoin::new(ROOM, 42);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let beta = title(&mut b, 2, "beta", 20, &[4], [0xb1; 32], [0xb2; 32]);
    // The other server holds another chain of alpha, a long one: the servers disagree, and its history takes turns.
    let renewals: Vec<u32> = (1..20).map(|k| 400 - 20 * k).collect();
    let long = title(&mut b, 66, "alpha", 400, &renewals, [0x66; 32], [0x66; 32]);
    let (s0, s1) = (
        serving(&mut b, 1, &[&alpha, &beta]),
        serving(&mut b, 2, &[&long, &beta]),
    );
    let mut m = member();
    // Both kept, confirmed a while ago: their lookups are refreshes.
    for it in [&alpha, &beta] {
        assert!(m.load(&kept_record(it, T - KEPT_REFRESH - 10), T));
    }
    let mut bus = Bus::new(vec![s0, s1], m);
    let (now, unix) = (bus.now, bus.unix());
    bus.m.query("alpha", now, unix, true);
    let mut seen = false;
    for _ in 0..4000 {
        bus.run();
        if bus.m.stats.histories >= 2 && bus.m.checking() > 0 {
            seen = true;
            break;
        }
        // One turn each, not as many as it takes.
        bus.now += Duration::from_millis(1);
        let (now, unix) = (bus.now, bus.unix());
        for s in &mut bus.s {
            if s.deadline().is_some_and(|t| t <= now) {
                s.tick(now, unix);
            }
        }
        if bus.m.deadline().is_some_and(|t| t <= now) {
            bus.m.tick(now, unix);
        }
    }
    assert!(seen, "alpha's history being checked");
    let asks = |m: &Member| m.stats.gets + m.stats.histories;
    let before = asks(&bus.m);
    let (now, unix) = (bus.now, bus.unix());
    bus.m.query("beta", now, unix, true);
    bus.run();
    assert_eq!(asks(&bus.m), before + 2, "beta's gets alone");
    assert!(bus.asks.is_empty(), "refreshes ask the room nothing");
}

/// A member's record of `it`'s last entry and zone, confirmed at `checked`.
fn kept_record(it: &Item, checked: u64) -> Vec<u8> {
    let last = it.entries.last().unwrap().clone();
    let mut rec = vec![3u8];
    rec.extend_from_slice(&last.anchor.as_ref().unwrap().1.time().to_le_bytes());
    rec.push(0); // its earliest time not a claim's
    rec.extend_from_slice(&checked.to_le_bytes());
    rec.extend(
        Item {
            id: it.id,
            entries: vec![last],
            zone: it.zone.clone(),
        }
        .encode(),
    );
    rec
}

// ---- R3: a first lookup asks the room through the relays (docs/networking/names.md) ----

/// A server holding `items`, with a title of its own named `name` (claimed two days ago: anyone's cheap registration).
fn junk_server(b: &mut Bitcoin, k: u32, items: &[&Item]) -> Server {
    let (key, item) = b.title((k % 250) as u8 + 1, &format!("junk{k}"), t(2), &[], [1; 32]);
    let mut s = Server::new(
        ROOM,
        Config {
            params: params(),
            titles: vec![Title { key, item }],
            max_names: MAX_NAMES,
            max_bytes: MAX_BYTES,
        },
        T,
    );
    for it in items {
        assert!(s.load(&record(it, T), T));
    }
    s
}

/// Review 2's finding 2, as R3 answers it: junk registrations, as many as one likes, are the whole of a first lookup's
/// sample, and show their own younger chain of the name (or say none). One honest server holds the owner's chain: it
/// dissents, the contest checks both runs, and the member gets the owner. Registrations buy no place: there is none.
#[test]
fn junk_registrations_dont_hide_the_owner_from_a_first_lookup() {
    let mut b = Bitcoin::new(ROOM, 40);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let fake = title(&mut b, 66, "alpha", 2, &[], [0x66; 32], [0x66; 32]);
    for (n, shows) in [(128u32, true), (128, false), (1280, true), (1280, false)] {
        let mut servers = vec![serving(&mut b, 1, &[&alpha])];
        for k in 0..n {
            let items: &[&Item] = if shows { &[&fake] } else { &[] };
            servers.push(junk_server(&mut b, k, items));
        }
        let mut bus = Bus::new(servers, member());
        const LOOKUPS: usize = 6;
        let (mut most, mut replies, mut fetches) = (Duration::ZERO, 0, 0);
        for k in 0..LOOKUPS {
            // A new names client each time (a new key), what it kept forgotten: each a first lookup.
            bus.m.stop();
            bus.m.kept.clear();
            bus.advance(Duration::from_secs(2));
            bus.mkey = [0x40 + k as u8; 32];
            let (mk, now) = (bus.mkey, bus.now);
            bus.m.start(mk, now);
            bus.m.ready(now);
            let (r0, f0) = (bus.replies, bus.m.stats.fetches);
            let (a, took) = bus.resolve("alpha");
            assert_eq!(
                a,
                Answer::Node([0xa1; 32]),
                "{n} junk, showing {shows}: lookup {k}"
            );
            if shows {
                assert_eq!(
                    bus.m.kept[&alpha.id].kept.earliest,
                    t(20),
                    "the owner's run"
                );
            }
            most = most.max(took);
            replies += bus.replies - r0;
            fetches += bus.m.stats.fetches - f0;
            assert_eq!(bus.m.stats.questions, 0, "no draw");
        }
        eprintln!(
            "{n} junk registrations {}: the owner every time ({LOOKUPS} lookups), at most {most:?}, {:.1} replies and \
             {:.1} fetches a lookup, the next starting at spread {}",
            if shows {
                "showing a younger chain"
            } else {
                "saying none"
            },
            replies as f64 / LOOKUPS as f64,
            fetches as f64 / LOOKUPS as f64,
            bus.m.spread()
        );
        if !shows {
            assert_eq!(fetches, 0, "one key shown: no contest");
        }
        if n == 1280 {
            assert!(bus.m.spread() > 6, "a large room: narrower");
        }
    }
}

/// The sample says none; a holder outside it dissents (`shown` zeros: any owner), and its owner is taken without a
/// session.
#[test]
fn none_shown_and_a_holder_dissents() {
    let mut b = Bitcoin::new(ROOM, 43);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let mut servers: Vec<Server> = (0..64).map(|k| junk_server(&mut b, k, &[])).collect();
    servers.push(serving(&mut b, 1, &[&alpha]));
    let mut bus = Bus::new(servers, member());
    let mut zeros = 0;
    for k in 0..10u8 {
        bus.m.stop();
        bus.m.kept.clear();
        bus.advance(Duration::from_secs(2));
        bus.mkey = [0x40 + k; 32];
        let (mk, now) = (bus.mkey, bus.now);
        bus.m.start(mk, now);
        bus.m.ready(now);
        let n = bus.asks.len();
        assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]), "{k}");
        zeros += bus.asks[n..]
            .iter()
            .any(|a| a.0 == AskMode::Dissent && a.2 == [0; 8]) as usize;
    }
    assert!(zeros >= 1, "{:?}", bus.asks);
    assert_eq!((bus.sends, bus.m.stats.fetches), (0, 0));
}

/// Forged replies under the member's tag, ahead of the servers': a forged entry, a forged anchor on a copy of the
/// owner's real entry, a forged zone on it. Each fails a check and takes no place: the owner's real reply is taken.
#[test]
fn junk_replies_take_no_place() {
    let mut b = Bitcoin::new(ROOM, 44);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let real = alpha.entries.last().unwrap().clone();
    let key66 = b.key(66, "alpha");
    let mut forged_zone =
        Zone::seal(&b.names, &key66, "alpha", 99, &[(None, [0x66; 32])], false).unwrap();
    forged_zone.owner = real.entry.owner;
    let item = |w: super::wire::WireEntry, zone: Option<Zone>| {
        super::wire::ReplyItem::Item(Box::new(Item {
            id: alpha.id,
            entries: vec![w],
            zone,
        }))
    };
    let mut junk = Vec::new();
    for k in 0..300u32 {
        let mut w = real.clone();
        match k % 3 {
            0 => w.entry.sig[(k % 64) as usize] ^= 1 + (k / 64) as u8,
            // The header's merkle root: the anchor's proof no longer reaches it.
            1 => w.anchor.as_mut().unwrap().1.0[36 + (k % 32) as usize] ^= 1,
            _ => {}
        }
        let zone = (k % 3 == 2).then(|| forged_zone.clone());
        let mut server = [0x55; 32];
        server[..4].copy_from_slice(&k.to_le_bytes());
        junk.push(Reply {
            nonce: [0; 16],
            server,
            region: 0,
            since: t(400),
            item: item(w, zone),
        });
    }
    let s0 = serving(&mut b, 1, &[&alpha]);
    let mut bus = Bus::new(vec![s0], member());
    bus.junk = junk;
    let (a, took) = bus.resolve("alpha");
    eprintln!(
        "300 junk replies a round: {took:?}, {} entries checked whole, {} refused",
        bus.m.stats.checked, bus.m.stats.refused
    );
    assert_eq!(a, Answer::Node([0xa1; 32]));
    assert!(bus.m.stats.refused >= 300, "{}", bus.m.stats.refused);
    assert_eq!(bus.m.stats.fetches, 0, "no contest: junk shows no owner");
    assert_eq!(bus.m.kept[&alpha.id].zone, alpha.zone, "the owner's zone");
}

/// The final review's finding 2: a server's replies under one reply tag are budgeted (16 a minute), and the tag is the
/// asker's names key, which any member reads in the ask and can name in asks of its own. Spending that budget at every
/// honest server just after a member's first round left only an impostor to reply, and its younger chain, one key
/// shown, was taken. The member sees the budget spent (replies under its tag to nonces it never sent) and decides
/// nothing while it is: no answer (the resolver's SERVFAIL), never the impostor's; the attack over, the owner.
#[test]
fn replies_spent_under_a_members_tag_dont_hand_its_lookup_to_an_impostor() {
    let mut b = Bitcoin::new(ROOM, 58);
    let bank = title(&mut b, 1, "bank", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let fake = title(&mut b, 66, "bank", 2, &[], [0x66; 32], [0x66; 32]);
    let mut servers: Vec<Server> = (1..=5).map(|k| serving(&mut b, k, &[&bank])).collect();
    servers.push(serving(&mut b, 6, &[&fake]));
    let mut bus = Bus::new(servers, member());
    // The forger knows the member's names key (from an ask of its own: here, any earlier lookup) and spends its reply
    // tag's budget at every honest server, 16 asks naming it at 2 a second (each server's reply rate).
    let forge = |bus: &mut Bus| {
        for k in 0..16u32 {
            let unix = bus.unix();
            for j in 0..5 {
                let mut nonce = [0xf0; 16];
                nonce[..4].copy_from_slice(&k.to_le_bytes());
                let ask = NameAsk {
                    key: bus.mkey,
                    region: 0,
                    time: unix,
                    nonce,
                    id: bank.id,
                    mode: AskMode::Share,
                    spread: 0,
                    shown: [0; 8],
                };
                let (now, via) = (bus.now, [0xf0; 16]);
                bus.s[j].input(
                    Input::Ask {
                        ask,
                        region: Some(0),
                        via,
                    },
                    now,
                    unix,
                );
            }
            bus.advance(Duration::from_millis(500));
        }
    };
    let lookup = |bus: &mut Bus| {
        let start = bus.now;
        let mut a = Answer::Wait;
        let mut first = true;
        while a == Answer::Wait && bus.now - start < Duration::from_secs(4) {
            let (now, unix) = (bus.now, bus.unix());
            a = bus.m.query("bank", now, unix, first);
            first = false;
            bus.advance(Duration::from_millis(10));
        }
        a
    };
    forge(&mut bus);
    let a = lookup(&mut bus);
    assert_ne!(a, Answer::Node([0x66; 32]), "never the impostor's");
    assert_eq!(a, Answer::Wait, "no answer while the budget is spent");
    assert!(!bus.m.kept.contains_key(&bank.id));
    // A minute on, nobody forging: the owner, its run older than the impostor's.
    bus.advance(Duration::from_secs(61));
    assert_eq!(lookup(&mut bus), Answer::Node([0xa1; 32]));
}

/// The final review's finding 5: a name let go, and its owner's last entry before the release (public, alive by its
/// own time) replayed to first lookups by made-up servers. Holders of the release held no owner, so they replied
/// none and kept quiet at the dissent, and a reply couldn't carry a release: one key shown, and the member took the
/// released owner (NXDOMAIN expected); once someone registered the name, the replayed run, older, left a contest
/// unsettled (its repliers never answer a fetch) and the next owner unresolved. Holders of a release now reply it.
#[test]
fn a_released_name_isnt_revived_by_replaying_its_last_entry() {
    use super::wire::{ReplyItem, WireEntry};
    let mut b = Bitcoin::new(ROOM, 56);
    let key = b.key(1, "shop");
    let claim = b.at(Kind::Claim, &key, "shop", [0; 32], t(30));
    let renew = b.at(Kind::Renew, &key, "shop", claim.id(), t(10));
    let release = b.at(Kind::Release, &key, "shop", renew.id(), t(1));
    let zone = Zone::seal(&b.names, &key, "shop", 1, &[(None, [0xa1; 32])], false).unwrap();
    let gone = b.item("shop", &[claim, renew.clone(), release], None);
    let replayed = |n: u8| Reply {
        nonce: [0; 16],
        server: [0xe0 + n; 32],
        region: 0,
        since: t(30),
        item: ReplyItem::Item(Box::new(Item {
            id: gone.id,
            entries: vec![WireEntry::of(&renew)],
            zone: Some(zone.clone()),
        })),
    };
    let servers = |b: &mut Bitcoin, items: &[&Item]| -> Vec<Server> {
        (1..=3).map(|k| serving(b, k, items)).collect()
    };
    let mut bus = Bus::new(servers(&mut b, &[&gone]), member());
    bus.junk = (0..4).map(replayed).collect();
    assert_eq!(bus.resolve("shop").0, Answer::Nx, "let go: nobody's");
    assert!(!bus.m.kept.contains_key(&gone.id));
    // Registered again since: the next owner, whatever the replay shows.
    let next = title(&mut b, 9, "shop", 0, &[], [0x99; 32], [0x99; 32]);
    let mut bus = Bus::new(servers(&mut b, &[&gone, &next]), member());
    bus.junk = (0..4).map(replayed).collect();
    assert_eq!(
        bus.resolve("shop").0,
        Answer::Node([0x99; 32]),
        "the next owner"
    );
}

/// Review 3's finding 2: "too big" replies, forged by anyone who knows the room's ID (no registration), each from a
/// made-up server claiming `since` 0, forced a contest that fetched every one of them (5 s each, 8 at once). A "too
/// big" now carries the last entry: forged with a broken one it is refused; with the owner's own, copied, it shows the
/// owner's key, whose zone an item already brought, so nothing is fetched.
#[test]
fn forged_too_big_replies_dont_stall_a_first_lookup() {
    let mut b = Bitcoin::new(ROOM, 49);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let real = alpha.entries.last().unwrap().clone();
    for copied in [false, true] {
        let mut junk = Vec::new();
        for k in 0..40u32 {
            let mut server = [0x55; 32];
            server[..4].copy_from_slice(&k.to_le_bytes());
            let mut w = real.clone();
            if !copied {
                w.entry.sig[(k % 64) as usize] ^= 1;
            }
            junk.push(Reply {
                nonce: [0; 16],
                server,
                region: 0,
                since: 0,
                item: super::wire::ReplyItem::TooBig(Box::new(Item {
                    id: alpha.id,
                    entries: vec![w],
                    zone: None,
                })),
            });
        }
        let s0 = serving(&mut b, 1, &[&alpha]);
        let mut bus = Bus::new(vec![s0], member());
        bus.junk = junk;
        let (a, took) = bus.resolve("alpha");
        eprintln!(
            "40 forged too-big replies a round (copied {copied}): {a:?} in {took:?}, {} fetches",
            bus.m.stats.fetches
        );
        assert_eq!(a, Answer::Node([0xa1; 32]), "copied {copied}");
        assert_eq!(bus.m.stats.fetches, 0, "copied {copied}: nothing fetched");
        assert_eq!(bus.m.kept[&alpha.id].zone, alpha.zone);
    }
}

/// Review 3's finding 2, in a contest (impostors' real back-orders, each on a server of its own): forged replies
/// copying a key's entry from made-up servers, each claiming `since` 0, crowd out its real holder, and every fetch of
/// them waits its 5 s. With one impostor whose run is checked, the owner's run unchecked gives no answer, never the
/// impostor's; with four, every key crowded (fetching them all would take 25 s), the contest ends within its time.
#[test]
fn a_contest_crowded_by_forged_repliers_ends_in_time_and_never_for_another_owner() {
    let mut b = Bitcoin::new(ROOM, 50);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    for impostors in [1u8, 4] {
        let mut shown = vec![alpha.clone()];
        for k in 0..impostors {
            shown.push(title(
                &mut b,
                66 + k,
                "alpha",
                10,
                &[],
                [0x66; 32],
                [0x66; 32],
            ));
        }
        let mut junk = Vec::new();
        // The owner's key crowded (40 copies, past what a contest fetches in its time; `since` 1, after the impostor's
        // lie); with four impostors, every key (8 copies each).
        let crowded = if impostors == 1 { 1 } else { shown.len() };
        for (k, it) in shown.iter().take(crowded).enumerate() {
            for j in 0..if impostors == 1 { 40 } else { 8u32 } {
                let mut server = [0x55; 32];
                server[..4].copy_from_slice(&(k as u32 * 64 + j).to_le_bytes());
                junk.push(Reply {
                    nonce: [0; 16],
                    server,
                    region: 0,
                    since: (impostors == 1) as u32,
                    item: super::wire::ReplyItem::Item(Box::new(Item {
                        id: alpha.id,
                        entries: vec![it.entries.last().unwrap().clone()],
                        zone: it.zone.clone(),
                    })),
                });
            }
        }
        let mut servers: Vec<Server> = (shown.iter().enumerate())
            .map(|(k, it)| serving(&mut b, 1 + k as u8, &[it]))
            .collect();
        if impostors == 1 {
            // The impostor's own server claims the earliest run of all, so its run is checked first.
            servers[1].lie_since = Some(0);
        }
        let mut bus = Bus::new(servers, member());
        bus.junk = junk;
        let start = bus.now;
        let (a, _) = bus.resolve("alpha");
        assert_ne!(a, Answer::Node([0x66; 32]), "{impostors} impostors");
        while bus.m.firsts() > 0 && bus.now - start < Duration::from_secs(60) {
            bus.advance(Duration::from_millis(100));
            let (now, unix) = (bus.now, bus.unix());
            assert_ne!(
                bus.m.query("alpha", now, unix, false),
                Answer::Node([0x66; 32]),
                "{impostors} impostors: never an impostor"
            );
        }
        let took = bus.now - start;
        eprintln!(
            "a contest of {impostors} impostors crowded by forged repliers: over in {took:?}, {} fetches",
            bus.m.stats.fetches
        );
        assert!(
            took <= Duration::from_secs(14), // CONTEST_FOR (10 s), the first round and the wait for the decision
            "{impostors} impostors: {took:?}"
        );
        assert!(!bus.m.kept.contains_key(&alpha.id), "nothing taken");
    }
}

/// Review 3's finding 3: two contests at once that fetch from one server (it replied for both names) each get their
/// own run. A fetched run went to the first contest waiting on its server, whichever name it was for: the honest run
/// was dropped there, the session forgotten, and the other name's run lost with it, so an impostor won or nobody did.
/// (Which servers a round reaches is drawn, so each kind runs several times; most run both contests.)
#[test]
fn two_contests_at_once_each_get_their_own_run() {
    let mut b = Bitcoin::new(ROOM, 51);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let beta = title(&mut b, 2, "beta", 20, &[4], [0xb1; 32], [0xb2; 32]);
    let fa = title(&mut b, 66, "alpha", 10, &[], [0x66; 32], [0x66; 32]);
    let fb = title(&mut b, 67, "beta", 10, &[], [0x67; 32], [0x67; 32]);
    for one_fake_server in [false, true] {
        let mut both = 0;
        for run in 0..8 {
            let mut servers = vec![serving(&mut b, 1, &[&alpha, &beta])];
            if one_fake_server {
                servers.push(serving(&mut b, 2, &[&fa, &fb]));
            } else {
                servers.push(serving(&mut b, 2, &[&fa]));
                servers.push(serving(&mut b, 3, &[&fb]));
            }
            let mut bus = Bus::new(servers, member());
            let (now, unix) = (bus.now, bus.unix());
            bus.m.query("alpha", now, unix, true);
            bus.m.query("beta", now, unix, true);
            bus.advance(Duration::from_secs(15));
            let k = (one_fake_server, run);
            // Decided by those lookups (a query now would start a lookup of its own).
            for it in [&alpha, &beta] {
                let kept = bus
                    .m
                    .kept
                    .get(&it.id)
                    .map(|n| n.zone.as_ref().unwrap().owner);
                assert_eq!(
                    kept,
                    Some(it.zone.as_ref().unwrap().owner),
                    "{k:?}: the owner kept"
                );
            }
            both += (bus.m.stats.contests == 2) as usize;
        }
        assert!(
            both >= 4,
            "one fake server {one_fake_server}: {both} of 8 ran both contests"
        );
    }
}

/// R3a: liars that are the whole of a first lookup's sample reply with the owner's own records, all public and valid,
/// but not the newest: its last entry with an old zone, with none, or a renewal behind (in its grace, so it doesn't
/// resolve). The dissent names what was shown, the entry and the zone with the key, so the one honest holder of the
/// newest differs and replies, and the member keeps the newest. Before R3a it named the key alone, and every honest
/// holder stayed silent.
#[test]
fn the_owners_own_records_shown_stale_dont_silence_the_dissent() {
    let mut b = Bitcoin::new(ROOM, 48);
    let key = b.key(1, "alpha");
    let claim = b.at(Kind::Claim, &key, "alpha", [0; 32], t(40));
    let r1 = b.at(Kind::Renew, &key, "alpha", claim.id(), t(32));
    let r2 = b.at(Kind::Renew, &key, "alpha", r1.id(), t(1));
    let old = Zone::seal(&b.names, &key, "alpha", 1, &[(None, [0x01; 32])], false).unwrap();
    let new = Zone::seal(&b.names, &key, "alpha", 2, &[(None, [0xa1; 32])], false).unwrap();
    let all = [claim.clone(), r1.clone(), r2.clone()];
    let current = b.item("alpha", &all, Some(new.clone()));
    let liars = [
        ("an old zone", b.item("alpha", &all, Some(old))),
        ("no zone", b.item("alpha", &all, None)),
        (
            "a renewal behind",
            b.item("alpha", &[claim, r1], Some(new.clone())),
        ),
        // No liar: every holder holds what was shown, and the dissent draws no reply.
        ("the newest everywhere", current.clone()),
    ];
    for (what, lie) in &liars {
        let mut servers: Vec<Server> = (0..128).map(|k| junk_server(&mut b, k, &[lie])).collect();
        servers.push(serving(&mut b, 1, &[&current]));
        let mut bus = Bus::new(servers, member());
        let (mut most, mut dissents) = (0, 0);
        for k in 0..6u8 {
            // A new names client each time, what it kept forgotten: each a first lookup.
            bus.m.stop();
            bus.m.kept.clear();
            bus.advance(Duration::from_secs(2));
            bus.mkey = [0x40 + k; 32];
            let (mk, now) = (bus.mkey, bus.now);
            bus.m.start(mk, now);
            bus.m.ready(now);
            let (r0, a0) = (bus.reply_nonces.len(), bus.asks.len());
            let (a, _) = bus.resolve("alpha");
            most = most.max(bus.reply_nonces.len() - r0);
            let dissent: Vec<[u8; 16]> = (bus.asks[a0..].iter())
                .filter(|a| a.0 == AskMode::Dissent)
                .map(|a| a.3)
                .collect();
            dissents += (bus.reply_nonces[r0..].iter())
                .filter(|n| dissent.contains(n))
                .count();
            assert_eq!(a, Answer::Node([0xa1; 32]), "{what}: lookup {k}");
            let kept = &bus.m.kept[&current.id];
            assert_eq!(
                kept.last.id(),
                r2.id(),
                "{what}: lookup {k}, the latest entry"
            );
            assert_eq!(
                kept.zone.as_ref(),
                Some(&new),
                "{what}: lookup {k}, the newest zone"
            );
        }
        assert_eq!(bus.m.stats.fetches, 0, "{what}: one key, no contest");
        eprintln!(
            "{what}: at most {most} replies a lookup from 129 holders, {dissents} to dissents in six lookups"
        );
        if what.starts_with("the newest") {
            assert_eq!(dissents, 0, "{what}: holders of what was shown dissented");
        } else {
            assert!(dissents >= 1, "{what}: the honest holder dissented");
        }
    }
}

/// One key's last entries from two servers, one a renewal behind: the latest is taken, and no history is needed.
#[test]
fn one_keys_two_last_entries_need_no_history() {
    let mut b = Bitcoin::new(ROOM, 45);
    let key = b.key(1, "alpha");
    let claim = b.at(Kind::Claim, &key, "alpha", [0; 32], t(30));
    let r1 = b.at(Kind::Renew, &key, "alpha", claim.id(), t(15));
    let r2 = b.at(Kind::Renew, &key, "alpha", r1.id(), t(2));
    let zone = Zone::seal(&b.names, &key, "alpha", 1, &[(None, [0xa1; 32])], false).unwrap();
    let behind = b.item("alpha", &[claim.clone(), r1.clone()], Some(zone.clone()));
    let current = b.item("alpha", &[claim, r1, r2.clone()], Some(zone));
    let (s0, s1) = (
        serving(&mut b, 1, &[&behind]),
        serving(&mut b, 2, &[&current]),
    );
    let mut bus = Bus::new(vec![s0, s1], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    assert_eq!(bus.m.kept[&current.id].last.id(), r2.id(), "the latest");
    assert_eq!((bus.m.stats.fetches, bus.m.stats.contests), (0, 0));
}

/// A dissent that comes after the decision (a slow relay), within 3 s: another owner starts a contest, and what was
/// kept is replaced by the older run.
#[test]
fn a_late_dissent_replaces_what_was_kept() {
    let mut b = Bitcoin::new(ROOM, 46);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let fake = title(&mut b, 66, "alpha", 10, &[], [0x66; 32], [0x66; 32]);
    let (s0, s1) = (serving(&mut b, 1, &[&fake]), serving(&mut b, 2, &[&alpha]));
    let mut bus = Bus::new(vec![s0, s1], member());
    bus.delay[1] = Duration::from_millis(1900);
    assert_eq!(
        bus.resolve("alpha").0,
        Answer::Node([0x66; 32]),
        "decided before the owner's reply came"
    );
    bus.advance(Duration::from_secs(4));
    assert_eq!(bus.m.stats.contests, 1);
    assert_eq!(bus.resolve("alpha").0, Answer::Node([0xa1; 32]));
    assert_eq!(bus.m.kept[&alpha.id].kept.earliest, t(20));
    // Past the late window, the lookup is over.
    assert_eq!(bus.m.firsts(), 0);
}

/// An item past what a reply carries is left out: the member fetches it through a session.
#[test]
fn an_oversized_item_is_fetched_not_replied() {
    let mut b = Bitcoin::new(ROOM, 47);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let mut s0 = serving(&mut b, 1, &[&alpha]);
    let size = alpha.encode().len();
    s0.reply_max = 600;
    assert!(size > 600, "{size}");
    let mut bus = Bus::new(vec![s0], member());
    let (a, took) = bus.resolve("alpha");
    eprintln!("an item of {size} bytes past a 600-byte reply: fetched in {took:?}");
    assert_eq!(a, Answer::Node([0xa1; 32]));
    assert_eq!(bus.m.stats.fetches, 1);
    assert!(bus.sends > 0, "through a session");
}

/// The next first lookup starts where the last found the room: at the spread that brought its replies (with no
/// dissent when that was everyone, nobody being left).
#[test]
fn a_first_lookup_starts_where_the_last_found_the_room() {
    let mut b = Bitcoin::new(ROOM, 48);
    let names: Vec<Item> = (0..8u8)
        .map(|k| {
            title(
                &mut b,
                k + 1,
                &format!("name{k}"),
                20,
                &[4],
                [k; 32],
                [k; 32],
            )
        })
        .collect();
    let refs: Vec<&Item> = names.iter().collect();
    let (s0, s1) = (serving(&mut b, 1, &refs), serving(&mut b, 2, &refs));
    let mut bus = Bus::new(vec![s0, s1], member());
    let mut everyone = 0;
    for k in 0..8u8 {
        let spread = bus.m.spread();
        let n = bus.asks.len();
        let (a, took) = bus.resolve(&format!("name{k}"));
        assert_eq!(a, Answer::Node([k; 32]));
        let modes: Vec<(AskMode, u8)> = bus.asks[n..].iter().map(|a| (a.0, a.1)).collect();
        assert_eq!(
            modes[0],
            (AskMode::Share, spread),
            "{k}: where the last found the room"
        );
        if spread == 0 {
            everyone += 1;
            assert!(
                !modes.iter().any(|m| m.0 == AskMode::Dissent),
                "no dissent: {modes:?}"
            );
            assert!(took <= Duration::from_millis(1300), "{took:?}");
        }
    }
    eprintln!("a room of two: {everyone} of 8 first lookups asked everyone at once");
}

/// A member's servers for refreshes (and the dialog's check, and puts) are redrawn every 15 minutes while it holds
/// them; none of it asks the room.
#[test]
fn servers_held_are_redrawn_every_fifteen_minutes() {
    let mut b = Bitcoin::new(ROOM, 49);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let servers = (1..=4).map(|k| serving(&mut b, k, &[&alpha])).collect();
    let mut bus = Bus::new(servers, member());
    let now = bus.now;
    bus.m.ids(7, now);
    bus.advance(Duration::from_secs(3));
    assert_eq!(bus.m.stats.questions, 1);
    for minute in 1..=16 {
        bus.advance(Duration::from_secs(60));
        let now = bus.now;
        bus.m.ids(7, now);
        bus.advance(Duration::from_millis(100));
        let want = if minute < 15 { 1 } else { 2 };
        assert_eq!(bus.m.stats.questions, want, "minute {minute}");
    }
    let now = bus.now;
    assert!(bus.m.put(alpha.clone(), now));
    bus.advance(Duration::from_secs(3));
    assert!(
        bus.asks.is_empty(),
        "the dialog's check and puts never ask the room"
    );
}

/// A guest asking several names at once: each lookup's rounds and its silence count from when its asks went out, not
/// from its start (NAMES loop 6a: with 4 asks a second, 10 names asked at once in a room of one server timed their
/// last rounds out while those asks still waited, so the member took the room for one nobody serves and answered
/// NXDOMAIN for every name, for 30 s and then doubling).
#[test]
fn names_asked_at_once_wait_for_their_asks_to_go_out() {
    let mut b = Bitcoin::new(ROOM, 82);
    let items: Vec<Item> = (0..8u8)
        .map(|i| {
            title(
                &mut b,
                40,
                &format!("many{i}"),
                20,
                &[4],
                [i + 1; 32],
                [1; 32],
            )
        })
        .collect();
    let refs: Vec<&Item> = items.iter().collect();
    let mut bus = Bus::new(vec![serving(&mut b, 1, &refs)], member());
    // A relay 0.8 s away: a round's replies come well after its ask left.
    bus.delay[0] = Duration::from_millis(800);
    let names: Vec<String> = (0..8).map(|i| format!("many{i}")).collect();
    let mut done = [None; 8];
    for (i, name) in names.iter().enumerate() {
        let (now, unix) = (bus.now, bus.unix());
        assert_eq!(bus.m.query(name, now, unix, true), Answer::Wait);
        done[i] = None;
    }
    // As a guest's resolver: a SERVFAIL after 4 s, the query sent again (the server's 2 replies a second may leave one
    // of the rounds that went together unanswered).
    for k in 1..=3000 {
        bus.advance(Duration::from_millis(10));
        for (i, name) in names.iter().enumerate() {
            let (now, unix) = (bus.now, bus.unix());
            if done[i].is_none() {
                let a = bus.m.query(name, now, unix, k % 400 == 0);
                if a != Answer::Wait {
                    done[i] = Some(a);
                }
            }
        }
    }
    for (i, d) in done.iter().enumerate() {
        assert_eq!(*d, Some(Answer::Node([i as u8 + 1; 32])), "{}", names[i]);
    }
    assert_eq!(
        bus.m.stats.nobody, 0,
        "nobody serves, said of a room that does"
    );
}

/// NAMES loop 6a (bench/net/REPORT.md "NAMES loop 6a"; a bench, not a check: `cargo test -p waarm64_ts --release
/// a_guest_asking_many_names_at_once -- --ignored --nocapture`): a guest asks `n` names at once in a room of `k`
/// servers that hold them all (the replies' budgets: 2 a second a server, 16 a minute a reply tag), its resolver asking
/// again as a guest's does (a SERVFAIL at 4 s, asked again at once): when each is answered.
#[test]
#[ignore]
fn a_guest_asking_many_names_at_once() {
    for (k, n) in [(1usize, 10usize), (2, 10), (2, 40), (5, 40), (20, 40)] {
        let mut b = Bitcoin::new(ROOM, 81);
        let items: Vec<Item> = (0..n)
            .map(|i| {
                title(
                    &mut b,
                    40,
                    &format!("many{i}"),
                    20,
                    &[4],
                    [i as u8; 32],
                    [1; 32],
                )
            })
            .collect();
        let refs: Vec<&Item> = items.iter().collect();
        let servers = (0..k)
            .map(|s| serving(&mut b, s as u8 + 1, &refs))
            .collect();
        let mut bus = Bus::new(servers, member());
        let start = bus.now;
        let names: Vec<String> = (0..n).map(|i| format!("many{i}")).collect();
        let mut done: Vec<Option<(Answer, Duration)>> = vec![None; n];
        let mut asked_at = vec![start; n];
        for (i, name) in names.iter().enumerate() {
            let (now, unix) = (bus.now, bus.unix());
            let a = bus.m.query(name, now, unix, true);
            if a != Answer::Wait {
                done[i] = Some((a, Duration::ZERO));
            }
        }
        let mut servfails = 0;
        while done.iter().any(Option::is_none) && bus.now - start < Duration::from_secs(60) {
            bus.advance(Duration::from_millis(10));
            for (i, name) in names.iter().enumerate() {
                if done[i].is_some() {
                    continue;
                }
                let (now, unix) = (bus.now, bus.unix());
                let again = now - asked_at[i] >= Duration::from_secs(4);
                if again {
                    servfails += 1;
                    asked_at[i] = now;
                }
                let a = bus.m.query(name, now, unix, again);
                if a != Answer::Wait {
                    done[i] = Some((a, now - start));
                }
            }
        }
        let within = |s: u64| {
            (done.iter())
                .filter(|d| {
                    d.as_ref().is_some_and(|(a, t)| {
                        matches!(a, Answer::Node(_)) && *t <= Duration::from_secs(s)
                    })
                })
                .count()
        };
        let nx = (done.iter())
            .filter(|d| matches!(d, Some((Answer::Nx, _))))
            .count();
        eprintln!(
            "# {k} servers, {n} names asked at once: answered within 1 s {}, 4 s {}, 10 s {}, 30 s {}, 60 s {}; \
             NXDOMAIN {nx}; SERVFAILs {servfails}; replies {}, asks {}",
            within(1),
            within(4),
            within(10),
            within(30),
            within(60),
            bus.replies,
            bus.asks.len()
        );
    }
}

/// Two asks for `id` from other members' keys of their own (counted by `n`), mode `share` at spread 0, to every
/// server: called every 10 ms, they take every reply a server may send (2 a second).
fn spend_replies(bus: &mut Bus, n: &mut u64, id: [u8; 32]) {
    for _ in 0..2 {
        *n += 1;
        let mut key = [0x55; 32];
        key[..8].copy_from_slice(&n.to_le_bytes());
        let mut nonce = [0x66; 16];
        nonce[..8].copy_from_slice(&n.to_le_bytes());
        let (now, unix) = (bus.now, bus.unix());
        let ask = NameAsk {
            key,
            region: 0,
            time: unix,
            nonce,
            id,
            mode: AskMode::Share,
            spread: 0,
            shown: [0; 8],
        };
        for (j, s) in bus.s.iter_mut().enumerate() {
            let via = [j as u8; 16];
            s.input(
                Input::Ask {
                    ask,
                    region: Some(0),
                    via,
                },
                now,
                unix,
            );
        }
    }
}

/// NAMES2 loop 5 (N6a's joiners, bench/net/REPORT.md "NAMES loop 6a"): a member that never heard the room, whose first
/// lookup's rounds all go unanswered because the room's reply budgets are spent by others (2 replies a second a
/// server), took the silence for "nobody serves" and answered NXDOMAIN for 30 s. A first silence from a room never
/// heard is SERVFAIL at once (the guest's resolver asks again), "nobody serves" only the second.
#[test]
fn a_first_silence_from_a_room_never_heard_is_servfail_not_nobody_serves() {
    let mut b = Bitcoin::new(ROOM, 83);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let mut bus = Bus::new(vec![serving(&mut b, 1, &[&alpha])], member());
    // Other members' asks, a few every 10 ms from keys of their own, take every reply the server may send.
    let mut n = 0u64;
    let mut flood = |bus: &mut Bus| spend_replies(bus, &mut n, alpha.id);
    for _ in 0..100 {
        flood(&mut bus);
        bus.advance(Duration::from_millis(10));
    }
    // The member's asks go out 5 ms off the flood's beat, so a reply freed is always taken by the flood first.
    bus.advance(Duration::from_millis(5));
    let start = bus.now;
    let (now, unix) = (bus.now, bus.unix());
    let mut a = bus.m.query("alpha", now, unix, true);
    while a == Answer::Wait && bus.now - start < Duration::from_secs(4) {
        bus.advance(Duration::from_millis(5));
        flood(&mut bus);
        bus.advance(Duration::from_millis(5));
        let (now, unix) = (bus.now, bus.unix());
        a = bus.m.query("alpha", now, unix, false);
    }
    let took = bus.now - start;
    assert_eq!(bus.replies, 0, "the room's replies were all spent");
    assert_eq!(a, Answer::ServFail, "a first silence, after {took:?}");
    assert!(
        took < Duration::from_secs(3),
        "SERVFAIL at the silence: {took:?}"
    );
    assert_eq!(bus.m.stats.nobody, 0, "not taken for nobody serves");
    // The load passes; the guest's resolver asks again at once: found.
    let (a, took) = bus.resolve("alpha");
    assert_eq!(a, Answer::Node([0xa1; 32]), "asked again: {took:?}");
}

/// NAMES2 loop 5b (N6a's 20 of 500 joiners still NXDOMAIN after loop 5): the room's replies stay spent past the guest's
/// first retry, so its second lookup meets silence too. The room has a server (it answers "who serves?", a budget of
/// its own): every silence is SERVFAIL, never "nobody serves", and once the load passes the name is found.
#[test]
fn a_room_whose_replies_stay_spent_past_a_first_retry_isnt_taken_for_nobody_serves() {
    let mut b = Bitcoin::new(ROOM, 84);
    let alpha = title(&mut b, 1, "alpha", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let mut bus = Bus::new(vec![serving(&mut b, 1, &[&alpha])], member());
    let mut n = 0u64;
    for _ in 0..100 {
        spend_replies(&mut bus, &mut n, alpha.id);
        bus.advance(Duration::from_millis(10));
    }
    bus.advance(Duration::from_millis(5));
    // The load lasts 10 s from the guest's first query; the guest asks again at once after each SERVFAIL (a query
    // waiting 4 s is the resolver's SERVFAIL), as a resolver does, for 20 s.
    let start = bus.now;
    let mut answers = Vec::new();
    let (now, unix) = (bus.now, bus.unix());
    let mut asked = now;
    let mut a = bus.m.query("alpha", now, unix, true);
    while bus.now - start < Duration::from_secs(20) {
        if a == Answer::Wait && bus.now - asked >= Duration::from_secs(4) {
            a = Answer::ServFail;
        }
        if a != Answer::Wait {
            answers.push((a, bus.now - start));
            if a != Answer::ServFail {
                break;
            }
        }
        bus.advance(Duration::from_millis(5));
        if bus.now - start < Duration::from_secs(10) {
            spend_replies(&mut bus, &mut n, alpha.id);
        }
        bus.advance(Duration::from_millis(5));
        let (now, unix) = (bus.now, bus.unix());
        if a != Answer::Wait {
            asked = now;
        }
        a = bus.m.query("alpha", now, unix, a != Answer::Wait);
    }
    eprintln!("the guest's answers: {answers:?}");
    let servfails = answers.iter().filter(|a| a.0 == Answer::ServFail).count();
    assert!(servfails >= 2, "silent past the first retry: {answers:?}");
    assert!(
        !answers.iter().any(|a| a.0 == Answer::Nx),
        "taken for nobody serves: {answers:?}"
    );
    assert_eq!(bus.m.stats.nobody, 0, "not taken for nobody serves");
    let (last, at) = *answers.last().unwrap();
    assert_eq!(last, Answer::Node([0xa1; 32]), "found once the load passed");
    assert!(
        at < Duration::from_secs(14),
        "found {at:?} after the first query"
    );
}

/// NAMES2 loop 5: a name in its grace resolved first while its renewal is pending (the servers hold only the chain in
/// its grace) is kept, and NXDOMAIN while fresh; once its renewal is anchored at the servers, a guest that keeps asking
/// finds it within [`KEPT_GRACE_REFRESH`] (was [`KEPT_REFRESH`], 5 minutes).
#[test]
fn a_kept_name_in_its_grace_finds_its_renewal_within_a_minute() {
    let mut b = Bitcoin::new(ROOM, 85);
    let key = b.key(1, "alpha");
    let claim = b.at(Kind::Claim, &key, "alpha", [0; 32], t(33));
    let zone = Zone::seal(&b.names, &key, "alpha", 1, &[(None, [0xa1; 32])], false).unwrap();
    let graced = b.item("alpha", std::slice::from_ref(&claim), Some(zone.clone()));
    let (s0, s1) = (
        serving(&mut b, 1, &[&graced]),
        serving(&mut b, 2, &[&graced]),
    );
    let mut bus = Bus::new(vec![s0, s1], member());
    assert_eq!(bus.resolve("alpha").0, Answer::Nx, "in its grace");
    assert!(bus.m.kept.contains_key(&graced.id), "kept");
    // Its renewal is anchored, and both servers hold it.
    bus.advance(Duration::from_secs(5));
    let renew = b.at(Kind::Renew, &key, "alpha", claim.id(), t(0));
    let renewed = b.item("alpha", &[claim, renew], Some(zone));
    let unix = bus.unix();
    for s in &mut bus.s {
        assert!(s.load(&record(&renewed, unix), unix));
    }
    // The guest asks every 2 s.
    let start = bus.now;
    loop {
        if bus.resolve("alpha").0 == Answer::Node([0xa1; 32]) {
            break;
        }
        assert!(
            bus.now - start < Duration::from_secs(KEPT_REFRESH + 30),
            "never found"
        );
        bus.advance(Duration::from_secs(2));
    }
    let took = bus.now - start;
    eprintln!("a renewal of a kept name in its grace found {took:?} after the servers held it");
    assert!(
        took <= Duration::from_secs(KEPT_GRACE_REFRESH + 5),
        "found {took:?} after the servers held it"
    );
}

/// review/names-pause-suspend finding N1: names asked at once queue their asks behind the rate
/// ([`super::member::ASKS_PER_SECOND`]); a first lookup's `dissent` waits there too, and its decision comes
/// [`super::member::DISSENT_WAIT`] after the dissent left, not after it was queued (else a holder who would dissent
/// is never asked in time).
#[test]
fn names_asked_at_once_decide_only_after_their_dissent_left() {
    use super::member::DISSENT_WAIT;
    let mut b = Bitcoin::new(ROOM, 86);
    let n = 12usize;
    let items: Vec<Item> = (0..n)
        .map(|i| {
            title(
                &mut b,
                40,
                &format!("burst{i}"),
                20,
                &[4],
                [i as u8 + 1; 32],
                [1; 32],
            )
        })
        .collect();
    let refs: Vec<&Item> = items.iter().collect();
    let servers = (0..8).map(|s| serving(&mut b, s + 1, &refs)).collect();
    let mut bus = Bus::new(servers, member());
    let names: Vec<String> = (0..n).map(|i| format!("burst{i}")).collect();
    let mut answered: Vec<Option<Instant>> = vec![None; n];
    for name in &names {
        let (now, unix) = (bus.now, bus.unix());
        assert_eq!(bus.m.query(name, now, unix, true), Answer::Wait);
    }
    let start = bus.now;
    while answered.iter().any(Option::is_none) && bus.now - start < Duration::from_secs(30) {
        bus.advance(Duration::from_millis(10));
        for (i, name) in names.iter().enumerate() {
            let (now, unix) = (bus.now, bus.unix());
            if answered[i].is_none() && bus.m.query(name, now, unix, false) != Answer::Wait {
                answered[i] = Some(now);
            }
        }
    }
    // Every ask queued has left.
    bus.advance(Duration::from_secs(10));
    let (mut dissents, mut early) = (0, Vec::new());
    for (i, it) in items.iter().enumerate() {
        let left = (bus.asks.iter().zip(&bus.asked_at))
            .find(|(a, (_, id))| a.0 == AskMode::Dissent && *id == it.id)
            .map(|(_, (t, _))| *t);
        let Some(left) = left else { continue };
        dissents += 1;
        let at = answered[i].expect("answered");
        if at < left + DISSENT_WAIT {
            early.push(format!(
                "{}: decided {:?} after its dissent left",
                names[i],
                at.saturating_duration_since(left)
            ));
        }
    }
    eprintln!("{dissents} of {n} names asked for dissent");
    assert!(
        dissents >= 3,
        "too few dissents to show anything: {dissents}"
    );
    assert!(
        early.is_empty(),
        "decided before the dissent's wait: {early:?}"
    );
}

/// Names asked at once: `x` first, then `others` nobody holds, in a room with no server (the asks only queue behind
/// [`super::member::ASKS_PER_SECOND`]). The bus, `x`'s title and its share ask's nonce.
fn x_behind_many(seed: u64, others: usize, ready: bool) -> (Bus, Bitcoin, Item, Item, [u8; 16]) {
    let mut b = Bitcoin::new(ROOM, seed);
    let x = title(&mut b, 1, "xname", 20, &[4], [0xa1; 32], [0xa2; 32]);
    let impostor = title(&mut b, 2, "xname", 10, &[3], [0x66; 32], [0x66; 32]);
    let mut bus = Bus::new(vec![], member());
    if !ready {
        // Bus::new made it ready: a member whose home region isn't up yet.
        bus.m.stop();
        let (mk, now) = (bus.mkey, bus.now);
        bus.m.start(mk, now);
    }
    let (now, unix) = (bus.now, bus.unix());
    assert_eq!(bus.m.query("xname", now, unix, true), Answer::Wait);
    for i in 0..others {
        let (now, unix) = (bus.now, bus.unix());
        assert_eq!(
            bus.m.query(&format!("other{i}"), now, unix, true),
            Answer::Wait
        );
    }
    bus.run();
    let nonce = (bus.asks.iter().zip(&bus.asked_at))
        .find(|(a, (_, id))| a.0 == AskMode::Share && *id == x.id)
        .map(|(a, _)| a.3)
        .expect("x's first round left");
    (bus, b, x, impostor, nonce)
}

fn reply_to(nonce: [u8; 16], server: u8, it: &Item) -> Reply {
    Reply {
        nonce,
        server: [server; 32],
        region: 0,
        since: t(20),
        // A reply carries the last entry alone.
        item: super::wire::ReplyItem::Item(Box::new(Item {
            id: it.id,
            entries: vec![it.entries.last().unwrap().clone()],
            zone: it.zone.clone(),
        })),
    }
}

/// review/template-gate-tidy-names finding 1: a first lookup's first reply takes the spread of the last round that
/// left, not of the last queued. Behind names asked at once, its "everyone" round (spread 0) waits for the rate while a
/// late reply to a narrower round comes: it asks for dissent, and doesn't decide on that reply alone 300 ms later.
#[test]
fn a_first_reply_while_the_everyone_round_waits_still_asks_for_dissent() {
    use super::member::{DISSENT_WAIT, EVERYONE_WAIT};
    let (mut bus, _b, x, _, nonce) = x_behind_many(87, 24, true);
    let start = bus.now;
    // Until x's third round (spread 0) is queued and its second has left.
    while bus.m.first_rounds(&x.id) != Some((3, 2)) {
        assert!(
            bus.now - start < Duration::from_secs(20),
            "x's rounds: {:?}",
            bus.m.first_rounds(&x.id)
        );
        bus.advance(Duration::from_millis(10));
    }
    let (now, unix) = (bus.now, bus.unix());
    bus.m
        .input(Input::Reply(reply_to(nonce, 0x51, &x)), now, unix);
    let at = bus.now;
    let mut decided = None;
    while bus.now - at < Duration::from_secs(10) && decided.is_none() {
        bus.advance(Duration::from_millis(10));
        let (now, unix) = (bus.now, bus.unix());
        if bus.m.query("xname", now, unix, false) != Answer::Wait {
            decided = Some(bus.now);
        }
    }
    let dissent = (bus.asks.iter().zip(&bus.asked_at))
        .find(|(a, (_, id))| a.0 == AskMode::Dissent && *id == x.id)
        .map(|(_, (t, _))| *t);
    let decided = decided.expect("x decided");
    eprintln!(
        "decided {:?} after the reply, the dissent left {:?} after it",
        decided - at,
        dissent.map(|d| d - at)
    );
    let dissent = dissent.expect("no dissent asked: decided on the reply alone");
    assert!(
        decided >= dissent + DISSENT_WAIT,
        "decided {:?} after its dissent left",
        decided.saturating_duration_since(dissent)
    );
    assert!(decided - at > EVERYONE_WAIT);
}

/// Moves the bus on `d` in 10 ms turns, ticking the member at most once a turn (as the room worker does: a deadline
/// left in the past would make [`Bus::advance`] spin). The turns that ended with its deadline still past.
fn turns(bus: &mut Bus, d: Duration) -> usize {
    let mut past = 0;
    for _ in 0..d.as_millis() / 10 {
        bus.now += Duration::from_millis(10);
        bus.run();
        let (now, unix) = (bus.now, bus.unix());
        if bus.m.deadline().is_some_and(|t| t <= now) {
            bus.m.tick(now, unix);
            bus.run();
            past += bus.m.deadline().is_some_and(|t| t <= now) as usize;
        }
    }
    past
}

/// review/template-gate-tidy-names finding 2: a contest's `fetch` waits for the home region, and the asks queued
/// behind it don't: another name's first round leaves, and the member's deadline isn't left in the past (a room worker
/// ticking it every turn until the region comes up).
#[test]
fn a_fetch_waiting_for_the_home_region_holds_back_no_other_ask() {
    let (mut bus, _b, x, impostor, nonce) = x_behind_many(88, 0, false);
    assert!(!bus.m.is_ready());
    // Two owner keys shown: a contest, whose fetches wait for the region.
    let (now, unix) = (bus.now, bus.unix());
    bus.m
        .input(Input::Reply(reply_to(nonce, 0x51, &x)), now, unix);
    bus.m
        .input(Input::Reply(reply_to(nonce, 0x52, &impostor)), now, unix);
    turns(&mut bus, Duration::from_secs(2));
    assert_eq!(
        bus.asked(AskMode::Fetch),
        0,
        "a fetch left before the region"
    );
    assert!(bus.m.stats.contests >= 1, "no contest");
    let (now, unix) = (bus.now, bus.unix());
    assert_eq!(bus.m.query("yname", now, unix, true), Answer::Wait);
    let past = turns(&mut bus, Duration::from_secs(2));
    let y = super::id::RoomNames::derive(ROOM).name_id("yname");
    let y_left =
        (bus.asks.iter().zip(&bus.asked_at)).any(|(a, (_, id))| a.0 == AskMode::Share && *id == y);
    assert!(
        y_left && past == 0,
        "another name's first round left: {y_left}; turns with the deadline past: {past} of 200"
    );
    // The region up: the fetches leave.
    let now = bus.now;
    bus.m.ready(now);
    bus.run();
    assert!(
        bus.asked(AskMode::Fetch) >= 1,
        "no fetch once the region was up"
    );
}
