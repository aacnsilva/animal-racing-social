use std::cell::Cell;
use std::fmt::Debug;
use std::panic::{self, AssertUnwindSafe};
use std::sync::Once;

const DEFAULT_SEED: u64 = 0x00a5_2026_1128_0001;
const MAX_SHRINK_RUNS: u32 = 2_000;

thread_local! {
    static QUIET: Cell<bool> = const { Cell::new(false) };
}

static HOOK: Once = Once::new();

fn install_quiet_hook() {
    HOOK.call_once(|| {
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            if !QUIET.with(Cell::get) {
                previous(info);
            }
        }));
    });
}

#[derive(Debug, Clone)]
struct SplitMix(u64);

impl SplitMix {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

#[derive(Debug)]
pub struct Source {
    tape: Vec<u64>,
    position: usize,
    random: Option<SplitMix>,
}

impl Source {
    fn random(seed: u64) -> Self {
        Self {
            tape: Vec::new(),
            position: 0,
            random: Some(SplitMix(seed)),
        }
    }

    fn replay(tape: Vec<u64>) -> Self {
        Self {
            tape,
            position: 0,
            random: None,
        }
    }

    pub fn draw(&mut self) -> u64 {
        let value = match &mut self.random {
            Some(rng) => {
                let value = rng.next();
                self.tape.push(value);
                value
            }
            None => self.tape.get(self.position).copied().unwrap_or(0),
        };
        self.position += 1;
        value
    }

    pub fn below(&mut self, bound: u64) -> u64 {
        if bound == 0 {
            return 0;
        }
        let value = match &mut self.random {
            Some(rng) => {
                let value = rng.next() % bound;
                self.tape.push(value);
                value
            }
            None => self.tape.get(self.position).copied().unwrap_or(0) % bound,
        };
        self.position += 1;
        value
    }

    pub fn u64_in(&mut self, low: u64, high: u64) -> u64 {
        assert!(low <= high, "empty range {low}..={high}");
        let span = high - low;
        if span == u64::MAX {
            self.draw()
        } else {
            low + self.below(span + 1)
        }
    }

    pub fn i64_in(&mut self, low: i64, high: i64) -> i64 {
        assert!(low <= high, "empty range {low}..={high}");
        let span = high.abs_diff(low);
        let offset = if span == u64::MAX {
            self.draw()
        } else {
            self.below(span + 1)
        };
        low.wrapping_add_unsigned(offset)
    }

    pub fn u32_in(&mut self, low: u32, high: u32) -> u32 {
        u32::try_from(self.u64_in(u64::from(low), u64::from(high))).expect("value in u32 range")
    }

    pub fn i32_in(&mut self, low: i32, high: i32) -> i32 {
        i32::try_from(self.i64_in(i64::from(low), i64::from(high))).expect("value in i32 range")
    }

    pub fn u8_in(&mut self, low: u8, high: u8) -> u8 {
        u8::try_from(self.u64_in(u64::from(low), u64::from(high))).expect("value in u8 range")
    }

    pub fn usize_in(&mut self, low: usize, high: usize) -> usize {
        let low = u64::try_from(low).expect("usize fits u64");
        let high = u64::try_from(high).expect("usize fits u64");
        usize::try_from(self.u64_in(low, high)).expect("value in usize range")
    }

    #[expect(
        clippy::cast_precision_loss,
        reason = "a 53-bit integer is exactly representable in f64"
    )]
    pub fn unit(&mut self) -> f64 {
        self.below(1 << 53) as f64 / 9_007_199_254_740_992.0
    }

    pub fn f64_in(&mut self, low: f64, high: f64) -> f64 {
        low + (high - low) * self.unit()
    }

    pub fn bool(&mut self) -> bool {
        self.below(2) == 1
    }

    pub fn chance(&mut self, probability: f64) -> bool {
        let unit = self.unit();
        unit > 0.0 && unit <= probability
    }

    pub fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        assert!(!items.is_empty(), "pick from an empty slice");
        &items[self.usize_in(0, items.len() - 1)]
    }

    pub fn vec<T>(
        &mut self,
        min: usize,
        max: usize,
        mut element: impl FnMut(&mut Self) -> T,
    ) -> Vec<T> {
        let mut items = Vec::new();
        while items.len() < min {
            items.push(element(self));
        }
        while items.len() < max && self.below(4) != 0 {
            items.push(element(self));
        }
        items
    }

    pub fn shuffle<T>(&mut self, items: &mut [T]) {
        for index in (1..items.len()).rev() {
            let pick = self.usize_in(0, index);
            items.swap(index, pick);
        }
    }

    pub fn bytes<const N: usize>(&mut self) -> [u8; N] {
        let mut bytes = [0u8; N];
        for chunk in bytes.chunks_mut(8) {
            let value = self.draw().to_le_bytes();
            chunk.copy_from_slice(&value[..chunk.len()]);
        }
        bytes
    }

    pub fn ascii(&mut self, min: usize, max: usize, alphabet: &[u8]) -> String {
        self.vec(min, max, |source| char::from(*source.pick(alphabet)))
            .into_iter()
            .collect()
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Config {
    pub cases: u32,
    pub seed: u64,
    pub shrink: bool,
}

impl Config {
    pub fn cases(cases: u32) -> Self {
        let scale = std::env::var("ARS_PROP_SCALE")
            .ok()
            .and_then(|value| value.parse::<u32>().ok())
            .unwrap_or(1)
            .max(1);
        let seed = std::env::var("ARS_PROP_SEED")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(DEFAULT_SEED);
        Self {
            cases: cases.saturating_mul(scale),
            seed,
            shrink: true,
        }
    }

    #[must_use]
    pub fn without_shrinking(self) -> Self {
        Self {
            shrink: false,
            ..self
        }
    }
}

fn name_hash(name: &str) -> u64 {
    name.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn quietly<R>(run: impl FnOnce() -> R) -> std::thread::Result<R> {
    QUIET.with(|quiet| {
        let was = quiet.replace(true);
        let outcome = panic::catch_unwind(AssertUnwindSafe(run));
        quiet.set(was);
        outcome
    })
}

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| {
            payload
                .downcast_ref::<&str>()
                .map(|text| (*text).to_owned())
        })
        .unwrap_or_else(|| "panic with a non-string payload".to_owned())
}

struct Runner<'a, T> {
    generate: &'a dyn Fn(&mut Source) -> T,
    property: &'a dyn Fn(&T) -> Result<(), String>,
}

impl<T> Runner<'_, T> {
    fn evaluate(&self, source: &mut Source) -> (T, Option<String>) {
        let value = (self.generate)(source);
        let failure = match quietly(|| (self.property)(&value)) {
            Ok(Ok(())) => None,
            Ok(Err(message)) => Some(message),
            Err(payload) => Some(panic_message(payload.as_ref())),
        };
        (value, failure)
    }

    fn replay(&self, tape: &[u64]) -> Option<(Vec<u64>, String)> {
        let mut source = Source::replay(tape.to_vec());
        let (_, failure) = quietly(|| self.evaluate(&mut source)).ok()?;
        let used = source.position.min(tape.len());
        failure.map(|message| (tape[..used].to_vec(), message))
    }

    fn shrink(&self, mut tape: Vec<u64>, mut message: String) -> (Vec<u64>, String) {
        let mut runs = 0u32;
        let mut improved = true;
        while improved && runs < MAX_SHRINK_RUNS {
            improved = false;
            for size in [8usize, 4, 2, 1] {
                let mut start = 0;
                while start + size <= tape.len() && runs < MAX_SHRINK_RUNS {
                    let mut candidate = tape.clone();
                    candidate.drain(start..start + size);
                    runs += 1;
                    if let Some((smaller, why)) = self.replay(&candidate) {
                        tape = smaller;
                        message = why;
                        improved = true;
                    } else {
                        start += 1;
                    }
                }
            }
            for index in 0..tape.len() {
                let mut low = 0u64;
                let mut high = tape[index];
                while low < high && runs < MAX_SHRINK_RUNS {
                    let middle = low + (high - low) / 2;
                    let mut candidate = tape.clone();
                    candidate[index] = middle;
                    runs += 1;
                    match self.replay(&candidate) {
                        Some((smaller, why)) if smaller.len() == tape.len() => {
                            tape = smaller;
                            message = why;
                            high = middle;
                            improved = true;
                        }
                        Some((smaller, why)) => {
                            tape = smaller;
                            message = why;
                            improved = true;
                            break;
                        }
                        None => low = middle + 1,
                    }
                }
                if index + 1 >= tape.len() {
                    break;
                }
            }
        }
        (tape, message)
    }
}

pub fn check<T: Debug>(
    name: &str,
    config: Config,
    generate: impl Fn(&mut Source) -> T,
    property: impl Fn(&T) -> Result<(), String>,
) {
    install_quiet_hook();
    let runner = Runner {
        generate: &generate,
        property: &property,
    };
    let base = config.seed ^ name_hash(name);
    for case in 0..config.cases {
        let seed = base.wrapping_add(u64::from(case).wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let mut source = Source::random(seed);
        let (_, failure) = runner.evaluate(&mut source);
        let Some(message) = failure else {
            continue;
        };
        let (tape, message) = if config.shrink {
            runner.shrink(source.tape, message)
        } else {
            (source.tape, message)
        };
        let shrunk = generate(&mut Source::replay(tape.clone()));
        panic!(
            "property '{name}' failed on case {case} (ARS_PROP_SEED={}).\nminimal input: {shrunk:#?}\nfailure: {message}\ntape: {tape:?}",
            config.seed
        );
    }
}

pub fn ensure(condition: bool, message: impl FnOnce() -> String) -> Result<(), String> {
    if condition { Ok(()) } else { Err(message()) }
}

#[cfg(test)]
mod tests {
    use super::{Config, Source, check, ensure};

    fn failing_message(run: impl FnOnce() + std::panic::UnwindSafe) -> String {
        let payload = std::panic::catch_unwind(run).expect_err("property should fail");
        payload
            .downcast_ref::<String>()
            .cloned()
            .unwrap_or_default()
    }

    #[test]
    fn passing_properties_pass() {
        check(
            "sum commutes",
            Config::cases(200),
            |source| (source.i64_in(-1000, 1000), source.i64_in(-1000, 1000)),
            |(a, b)| ensure(a + b == b + a, || "addition".into()),
        );
    }

    #[test]
    fn failures_shrink_to_a_minimal_counterexample() {
        let message = failing_message(|| {
            check(
                "small numbers",
                Config::cases(200),
                |source| source.u64_in(0, 10_000),
                |value| ensure(*value < 500, || format!("{value} too big")),
            );
        });
        assert!(message.contains("minimal input: 500"), "{message}");
    }

    #[test]
    fn vectors_shrink_by_dropping_elements() {
        let message = failing_message(|| {
            check(
                "no sevens",
                Config::cases(300),
                |source| source.vec(0, 20, |source| source.u64_in(0, 9)),
                |items| ensure(!items.contains(&7), || "found a seven".into()),
            );
        });
        assert!(message.contains("minimal input: [\n    7,\n]"), "{message}");
    }

    #[test]
    fn panics_are_failures_too() {
        let message = failing_message(|| {
            check(
                "panics",
                Config::cases(50),
                |source| source.u32_in(0, 100),
                |value| {
                    assert!(*value < 10, "value {value}");
                    Ok(())
                },
            );
        });
        assert!(message.contains("minimal input: 10"), "{message}");
    }

    #[test]
    fn runs_are_deterministic() {
        let draw = || {
            let mut source = Source::random(42);
            (0..16).map(|_| source.u64_in(0, 1000)).collect::<Vec<_>>()
        };
        assert_eq!(draw(), draw());
    }

    #[test]
    fn ranges_are_respected() {
        check(
            "ranges",
            Config::cases(500),
            |source| {
                (
                    source.i64_in(-5, 5),
                    source.f64_in(1.5, 2.5),
                    source.usize_in(3, 3),
                    source.i64_in(i64::MIN, i64::MAX),
                )
            },
            |(int, float, fixed, _)| {
                ensure((-5..=5).contains(int), || format!("{int}"))?;
                ensure((1.5..2.5).contains(float), || format!("{float}"))?;
                ensure(*fixed == 3, || format!("{fixed}"))
            },
        );
    }
}
