//! Separable Lanczos3 with a single intermediate scanline, including for alpha.
use super::reserved;
use crate::config::{ResizeConfig, ResizeMode};
use crate::error::{CompressionError, Result};
use image::{DynamicImage, ImageBuffer, Pixel, Primitive};
use std::ops::Range;

/// Cover and Fill only materialize the visible center of the scaled image.
/// Keep the full scale for the filter centers so pixels match resize-then-crop.
#[derive(Clone, Copy)]
pub(crate) struct ResizePlan {
    pub(super) scaled: (u32, u32),
    pub(crate) output: (u32, u32),
}

impl ResizePlan {
    pub(crate) fn new(
        source: (u32, u32),
        config: &ResizeConfig,
        bytes_per_pixel: u8,
    ) -> Result<Self> {
        let scaled = calculate_resize_dimensions(
            source.0,
            source.1,
            config.width,
            config.height,
            config.preserve_aspect,
            config.mode,
        )?;
        let output = match (config.mode, config.width, config.height) {
            (ResizeMode::Cover | ResizeMode::Fill, Some(w), Some(h)) => (w, h),
            _ => scaled,
        };
        validate_resize_workspace(source.0, source.1, output.0, output.1, bytes_per_pixel)?;
        Ok(Self { scaled, output })
    }
}

fn calculate_resize_dimensions(
    orig_w: u32,
    orig_h: u32,
    target_w: Option<u32>,
    target_h: Option<u32>,
    preserve_aspect: bool,
    mode: ResizeMode,
) -> Result<(u32, u32)> {
    let scaled = |numerator: u64, denominator: u32, round_up: bool| -> Result<u32> {
        let value = if round_up {
            numerator.div_ceil(u64::from(denominator))
        } else {
            numerator / u64::from(denominator)
        };
        u32::try_from(value.max(1)).map_err(|_| CompressionError::MemoryLimitExceeded)
    };
    Ok(match (target_w, target_h) {
        (Some(w), Some(h)) => {
            if !preserve_aspect || mode == ResizeMode::Exact {
                (w, h)
            } else {
                let wider = u64::from(w) * u64::from(orig_h) > u64::from(h) * u64::from(orig_w);
                match mode {
                    ResizeMode::Fit => {
                        if wider {
                            (scaled(u64::from(h) * u64::from(orig_w), orig_h, false)?, h)
                        } else {
                            (w, scaled(u64::from(w) * u64::from(orig_h), orig_w, false)?)
                        }
                    }
                    ResizeMode::Fill | ResizeMode::Cover => {
                        if wider {
                            (w, scaled(u64::from(w) * u64::from(orig_h), orig_w, true)?)
                        } else {
                            (scaled(u64::from(h) * u64::from(orig_w), orig_h, true)?, h)
                        }
                    }
                    ResizeMode::Exact => (w, h),
                }
            }
        }
        (Some(w), None) => {
            if preserve_aspect {
                (w, scaled(u64::from(w) * u64::from(orig_h), orig_w, false)?)
            } else {
                (w, orig_h)
            }
        }
        (None, Some(h)) => {
            if preserve_aspect {
                (scaled(u64::from(h) * u64::from(orig_w), orig_h, false)?, h)
            } else {
                (orig_w, h)
            }
        }
        (None, None) => (orig_w, orig_h),
    })
}

struct Span {
    first: usize,
    weights: Range<usize>,
}

struct Axis {
    spans: Vec<Span>,
    weights: Vec<f32>,
}

/// Account for both images, one four-channel float row and the two filter tables.
/// Also bound the work when Exact turns a very wide strip into a very tall one.
fn validate_resize_workspace(
    orig_w: u32,
    orig_h: u32,
    new_w: u32,
    new_h: u32,
    bytes_per_pixel: u8,
) -> Result<()> {
    if [orig_w, orig_h, new_w, new_h].contains(&0) {
        return Err(CompressionError::InvalidConfig {
            field: "resize".into(),
            reason: "source and target dimensions must be positive".into(),
        });
    }
    if (orig_w, orig_h) == (new_w, new_h) {
        return Ok(());
    }
    let [w, h, x, y] = [orig_w, orig_h, new_w, new_h].map(u64::from);
    let tables = 32 * (w.max(x) + h.max(y)) + size_of::<Span>() as u64 * (x + y);
    let bytes = (w * h)
        .saturating_add(x * y)
        .saturating_mul(u64::from(bytes_per_pixel))
        .saturating_add(16 * w + tables);
    if bytes > super::memory_budget() / 2 || w * y > super::memory_budget() / 8 {
        return Err(CompressionError::MemoryLimitExceeded);
    }
    Ok(())
}

fn sinc(x: f32) -> f32 {
    if x == 0.0 {
        return 1.0;
    }
    let angle = std::f32::consts::PI * x;
    angle.sin() / angle
}

impl Axis {
    fn new(source: usize, scaled: usize, dest: usize) -> Result<Self> {
        let first_output = (scaled - dest) / 2;
        let ratio = source as f64 / scaled as f64;
        let scale = ratio.max(1.0);
        let mut spans = reserved(dest)?;
        // At most six scaled taps plus two rounded endpoints per output pixel.
        let mut weights = reserved(8 * source.max(dest))?;
        for i in first_output..first_output + dest {
            let start = weights.len();
            let center = (i as f64 + 0.5) * ratio;
            let first = if source == scaled {
                weights.push(1.0);
                i
            } else {
                let first = (center - 3.0 * scale).floor().max(0.0) as usize;
                let end = ((center + 3.0 * scale).ceil() as usize).min(source);
                let mut sum = 0.0;
                for tap in first..end {
                    let d = ((tap as f64 + 0.5 - center) / scale) as f32;
                    let weight = if d.abs() < 3.0 {
                        sinc(d) * sinc(d / 3.0)
                    } else {
                        0.0
                    };
                    sum += weight;
                    weights.push(weight);
                }
                for weight in &mut weights[start..] {
                    *weight /= sum;
                }
                first
            };
            spans.push(Span {
                first,
                weights: start..weights.len(),
            });
        }
        Ok(Self { spans, weights })
    }

    fn iter(&self) -> impl Iterator<Item = (usize, &[f32])> {
        self.spans
            .iter()
            .map(|span| (span.first, &self.weights[span.weights.clone()]))
    }
}

trait Sample: Into<f32> + Copy {
    fn finish(value: f32) -> Self;
}

impl Sample for u8 {
    fn finish(value: f32) -> Self {
        value.round() as u8
    }
}
impl Sample for u16 {
    fn finish(value: f32) -> Self {
        value.round() as u16
    }
}
impl Sample for f32 {
    fn finish(value: f32) -> Self {
        value
    }
}

fn resample<const C: usize, P: Pixel + 'static>(
    image: &ImageBuffer<P, Vec<P::Subpixel>>,
    plan: ResizePlan,
) -> Result<ImageBuffer<P, Vec<P::Subpixel>>>
where
    P::Subpixel: Sample,
{
    let (width, height) = plan.output;
    let stride = image.width() as usize;
    let horizontal = Axis::new(stride, plan.scaled.0 as usize, width as usize)?;
    let vertical = Axis::new(
        image.height() as usize,
        plan.scaled.1 as usize,
        height as usize,
    )?;
    let (pixels, _) = image.as_raw().as_chunks::<C>();
    // Vertical filtering only needs columns touched by a horizontal tap.
    let left_edge = horizontal.spans[0].first;
    let last = &horizontal.spans[width as usize - 1];
    let columns = left_edge..last.first + last.weights.len();
    let mut row = reserved(columns.len())?;
    row.resize(columns.len(), [0.0f32; C]);
    let count = width as usize * height as usize;
    let mut output = reserved(count * C)?;
    let mut progress = crate::progress::Counter::pixels(
        "resize",
        "Resizing image",
        "Resampling one output row at a time.",
        count,
    );
    let alpha = C == 2 || C == 4;
    for (first, weights) in vertical.iter() {
        row.fill([0.0; C]);
        let lines = pixels[first * stride..].chunks_exact(stride);
        for (&weight, line) in weights.iter().zip(lines) {
            if weight == 0.0 {
                continue;
            }
            for (acc, pixel) in row.iter_mut().zip(&line[columns.clone()]) {
                // Weight colors by coverage before filtering, avoiding hidden RGB bleed.
                let color_weight = if alpha {
                    weight * pixel[C - 1].into()
                } else {
                    weight
                };
                for c in 0..C - usize::from(alpha) {
                    acc[c] += color_weight * pixel[c].into();
                }
                if alpha {
                    acc[C - 1] += color_weight;
                }
            }
        }
        for (left, weights) in horizontal.iter() {
            let mut pixel = [0.0; C];
            for (&weight, sample) in weights.iter().zip(&row[left - left_edge..]) {
                for c in 0..C {
                    pixel[c] += weight * sample[c];
                }
            }
            if alpha {
                let coverage = pixel[C - 1];
                for color in &mut pixel[..C - 1] {
                    *color = if coverage > 0.0 {
                        *color / coverage
                    } else {
                        0.0
                    };
                }
                pixel[C - 1] = coverage.clamp(0.0, P::Subpixel::DEFAULT_MAX_VALUE.into());
            }
            output.extend_from_slice(&pixel.map(P::Subpixel::finish));
        }
        progress.advance(width as usize);
    }
    ImageBuffer::from_raw(width, height, output).ok_or(CompressionError::MemoryLimitExceeded)
}

pub(super) fn resize(img: &DynamicImage, plan: ResizePlan) -> Result<DynamicImage> {
    use DynamicImage::*;
    let mut result = match img {
        ImageLuma8(b) => ImageLuma8(resample::<1, _>(b, plan)?),
        ImageLumaA8(b) => ImageLumaA8(resample::<2, _>(b, plan)?),
        ImageRgb8(b) => ImageRgb8(resample::<3, _>(b, plan)?),
        ImageRgba8(b) => ImageRgba8(resample::<4, _>(b, plan)?),
        ImageLuma16(b) => ImageLuma16(resample::<1, _>(b, plan)?),
        ImageLumaA16(b) => ImageLumaA16(resample::<2, _>(b, plan)?),
        ImageRgb16(b) => ImageRgb16(resample::<3, _>(b, plan)?),
        ImageRgba16(b) => ImageRgba16(resample::<4, _>(b, plan)?),
        ImageRgb32F(b) => ImageRgb32F(resample::<3, _>(b, plan)?),
        ImageRgba32F(b) => ImageRgba32F(resample::<4, _>(b, plan)?),
        _ => {
            return Err(CompressionError::UnsupportedFormat {
                detected: format!("{:?} pixels", img.color()),
                fallback: None,
            })
        }
    };
    result
        .set_color_space(img.color_space())
        .map_err(super::image_decode_error)?;
    Ok(result)
}
