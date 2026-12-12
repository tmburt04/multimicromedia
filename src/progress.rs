//! Optional, best-effort progress for browser integrations. Counters describe
//! one phase of work, never an estimated percentage of the complete operation.

pub(crate) fn stage(key: &str, title: &str, detail: &str) {
    emit(key, title, detail, None);
}

#[cfg(not(target_arch = "wasm32"))]
fn emit(_key: &str, _title: &str, _detail: &str, _counts: Option<(usize, usize, &str)>) {}

#[cfg(target_arch = "wasm32")]
fn emit(key: &str, title: &str, detail: &str, counts: Option<(usize, usize, &str)>) {
    use wasm_bindgen::{JsCast, JsValue};

    // No callback means no event object allocation. A consumer's progress
    // callback must never make an otherwise valid compression fail.
    let Ok(callback) = js_sys::Reflect::get(&js_sys::global(), &"__mmm_progress__".into()) else {
        return;
    };
    let Some(callback) = callback.dyn_ref::<js_sys::Function>() else {
        return;
    };
    let event = js_sys::Object::new();
    let _ = js_sys::Reflect::set(&event, &"stageKey".into(), &key.into());
    let _ = js_sys::Reflect::set(&event, &"stage".into(), &title.into());
    let _ = js_sys::Reflect::set(&event, &"detail".into(), &detail.into());
    if let Some((completed, total, unit)) = counts {
        let _ = js_sys::Reflect::set(&event, &"completed".into(), &(completed as f64).into());
        let _ = js_sys::Reflect::set(&event, &"total".into(), &(total as f64).into());
        let _ = js_sys::Reflect::set(&event, &"unit".into(), &unit.into());
    }
    let _ = callback.call1(&JsValue::UNDEFINED, &event);
}

pub(crate) const PIXEL_CHUNK: usize = 65_536;

/// Emits at most roughly one hundred updates per phase. Call once per chunk,
/// outside hot per-pixel loops, so reporting does not dominate image processing.
pub(crate) struct Counter {
    key: &'static str,
    title: &'static str,
    detail: &'static str,
    unit: &'static str,
    total: usize,
    completed: usize,
    step: usize,
    next: usize,
}

impl Counter {
    pub(crate) fn pixels(
        key: &'static str,
        title: &'static str,
        detail: &'static str,
        total: usize,
    ) -> Self {
        Self::new(key, title, detail, total, "pixels")
    }

    pub(crate) fn bytes(
        key: &'static str,
        title: &'static str,
        detail: &'static str,
        total: usize,
    ) -> Self {
        Self::new(key, title, detail, total, "bytes")
    }

    fn new(
        key: &'static str,
        title: &'static str,
        detail: &'static str,
        total: usize,
        unit: &'static str,
    ) -> Self {
        let step = total.div_ceil(100).max(PIXEL_CHUNK);
        emit(key, title, detail, Some((0, total, unit)));
        Self {
            key,
            title,
            detail,
            unit,
            total,
            completed: 0,
            step,
            next: step,
        }
    }

    pub(crate) fn advance(&mut self, count: usize) {
        self.completed = self.completed.saturating_add(count).min(self.total);
        if self.completed >= self.next || self.completed == self.total {
            emit(
                self.key,
                self.title,
                self.detail,
                Some((self.completed, self.total, self.unit)),
            );
            self.next = self.completed.saturating_add(self.step);
        }
    }
}
