use std::cell::RefCell;

#[path = "../policy.rs"]
mod policy;

const WINDOW: usize = 64;
const NEUTRAL: u8 = 6;

struct Window {
    samples: [u8; WINDOW],
    counts: [u32; 6],
    next: usize,
}

impl Window {
    const fn new() -> Self {
        Self {
            samples: [NEUTRAL; WINDOW],
            counts: [0; 6],
            next: 0,
        }
    }

    fn push(&mut self, sample: u8) {
        let oldest = self.samples[self.next];
        if oldest != NEUTRAL {
            self.counts[oldest as usize] -= 1;
        }
        if sample != NEUTRAL {
            self.counts[sample as usize] += 1;
        }
        self.samples[self.next] = sample;
        self.next = (self.next + 1) % WINDOW;
    }

    fn decision(&self) -> u32 {
        let mut recent_archive = 0;
        for age in 1..=3 {
            let sample = self.samples[(self.next + WINDOW - age) % WINDOW];
            if sample == 0 || sample == 3 {
                recent_archive += 1;
            }
        }
        let [a, b, ab, ah, bh, abh] = self.counts;
        if recent_archive >= 2 {
            0
        } else {
            policy::boot_first(a, b, ab, ah, bh, abh)
        }
    }
}

thread_local! {
    static STATE: RefCell<Window> = const { RefCell::new(Window::new()) };
}

#[no_mangle]
pub extern "C" fn reset() {
    STATE.with(|state| *state.borrow_mut() = Window::new());
}

#[no_mangle]
pub extern "C" fn decision() -> u32 {
    STATE.with(|state| state.borrow().decision())
}

// Codes 0..=2 are archive-only, boot-only and joint failures on training
// receipts. Codes 3..=5 are the same outcomes on holdout receipts. Both
// successful and incomplete observations occupy a neutral slot.
#[no_mangle]
pub extern "C" fn push_decide(code: u32) -> u32 {
    if code > u32::from(NEUTRAL) {
        return u32::MAX;
    }
    STATE.with(|state| {
        let mut window = state.borrow_mut();
        window.push(code as u8);
        window.decision()
    })
}
