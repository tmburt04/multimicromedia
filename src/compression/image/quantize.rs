use crate::error::{CompressionError, Result};
use std::borrow::Cow;
use std::collections::HashMap;

// Palette training does not need every pixel of a large photograph. Stratified
// sampling bounds training memory to 4 MiB and includes every region of the image.
const MAX_TRAINING_PIXELS: usize = 1 << 20;
const COLOR_CACHE_SIZE: usize = 1 << 16;

pub(super) struct IndexedPixels {
    pub palette: Vec<[u8; 4]>,
    pub indices: Vec<u8>,
}

/// Preserve exact colors when possible; otherwise use the MIT-licensed NeuQuant encoder.
pub(super) fn quantize_rgba(
    pixels: &[u8],
    max_colors: u16,
    sample_factor: i32,
) -> Result<IndexedPixels> {
    quantize_pixels(pixels, 4, max_colors, sample_factor)
}

pub(super) fn quantize_pixels(
    pixels: &[u8],
    channels: usize,
    max_colors: u16,
    sample_factor: i32,
) -> Result<IndexedPixels> {
    validate_pixels(pixels, channels, max_colors)?;
    let pixel_count = pixels.len() / channels;
    if pixel_count as u64 > super::MAX_PALETTE_PIXELS {
        return Err(CompressionError::MemoryLimitExceeded);
    }
    if let Some(indexed) = exact_palette(pixels, channels, max_colors)? {
        return Ok(indexed);
    }
    let training = training_pixels(pixels, channels)?;
    let sample_factor = sample_factor.clamp(1, 30).min((training.len() / 4) as i32);
    crate::progress::stage(
        "train-palette",
        "Building the color palette",
        &format!("Training on {} sampled pixels for up to {} colors. Palette training does not report a percentage.", training.len() / 4, max_colors),
    );
    let quantizer = color_quant::NeuQuant::new(sample_factor, max_colors as usize, &training);
    drop(training);
    let mut palette: Vec<[u8; 4]> = quantizer
        .color_map_rgba()
        .chunks_exact(4)
        .map(|c| [c[0], c[1], c[2], c[3]])
        .collect();
    let mut indices = Vec::new();
    indices
        .try_reserve_exact(pixel_count)
        .map_err(|_| CompressionError::MemoryLimitExceeded)?;

    // This is an exact-key cache, not a color approximation. Repeated colors
    // avoid NeuQuant's nearest-palette search; collisions simply replace entries.
    let mut cache = Vec::new();
    cache
        .try_reserve_exact(COLOR_CACHE_SIZE)
        .map_err(|_| CompressionError::MemoryLimitExceeded)?;
    cache.resize(COLOR_CACHE_SIZE, 0u64);
    let mut opaque = true;
    let mut progress = crate::progress::Counter::pixels(
        "map-palette",
        "Mapping pixels to colors",
        "Assigning every source pixel to the selected palette.",
        pixel_count,
    );
    for chunk in pixels.chunks(crate::progress::PIXEL_CHUNK * channels) {
        for pixel in chunk.chunks_exact(channels) {
            let color = rgba(pixel);
            opaque &= color[3] == 255;
            let key = u32::from_le_bytes(color);
            let slot = (key.wrapping_mul(0x9e37_79b1) >> 16) as usize;
            let entry = cache[slot];
            let index = if entry >> 40 != 0 && entry as u32 == key {
                (entry >> 32) as u8
            } else {
                let index = quantizer.index_of(&color) as u8;
                cache[slot] = (1 << 40) | ((index as u64) << 32) | key as u64;
                index
            };
            indices.push(index);
        }
        progress.advance(chunk.len() / channels);
    }
    // Quantization must not introduce transparency into an opaque source.
    if opaque {
        for color in &mut palette {
            color[3] = 255;
        }
    }
    Ok(IndexedPixels { palette, indices })
}

fn validate_pixels(pixels: &[u8], channels: usize, max_colors: u16) -> Result<()> {
    if !(1..=4).contains(&channels)
        || pixels.is_empty()
        || !pixels.len().is_multiple_of(channels)
        || !(2..=256).contains(&max_colors)
    {
        return Err(CompressionError::InvalidInput {
            reason: "quantization requires gray/gray-alpha/RGB/RGBA pixels and 2–256 colors".into(),
        });
    }
    Ok(())
}

fn rgba(pixel: &[u8]) -> [u8; 4] {
    match pixel {
        [gray] => [*gray, *gray, *gray, 255],
        [gray, alpha] => [*gray, *gray, *gray, *alpha],
        [red, green, blue] => [*red, *green, *blue, 255],
        _ => [pixel[0], pixel[1], pixel[2], pixel[3]],
    }
}

fn training_pixels(pixels: &[u8], channels: usize) -> Result<Cow<'_, [u8]>> {
    crate::progress::stage(
        "sample-palette",
        "Sampling image colors",
        "Choosing a bounded, evenly distributed sample for palette training.",
    );
    let pixel_count = pixels.len() / channels;
    if channels == 4 && pixel_count <= MAX_TRAINING_PIXELS {
        return Ok(Cow::Borrowed(pixels));
    }
    let count = pixel_count.min(MAX_TRAINING_PIXELS);
    let mut sample = Vec::new();
    sample
        .try_reserve_exact(count * 4)
        .map_err(|_| CompressionError::MemoryLimitExceeded)?;
    let mut random = 0x6d2b_79f5u32;
    for i in 0..count {
        // A different deterministic offset within each stratum avoids sampling
        // only a repeating column or texture phase. u64 also works on WASM32.
        let start = (i as u64 * pixel_count as u64 / count as u64) as usize;
        let end = ((i + 1) as u64 * pixel_count as u64 / count as u64) as usize;
        random ^= random << 13;
        random ^= random >> 17;
        random ^= random << 5;
        let index = start + random as usize % (end - start);
        sample.extend_from_slice(&rgba(&pixels[index * channels..(index + 1) * channels]));
    }
    Ok(Cow::Owned(sample))
}

/// Return an exact palette for 8-bit pixels, stopping at the first excess color.
pub(super) fn exact_palette(
    pixels: &[u8],
    channels: usize,
    max_colors: u16,
) -> Result<Option<IndexedPixels>> {
    validate_pixels(pixels, channels, max_colors)?;
    let mut palette = Vec::with_capacity(max_colors as usize);
    let mut colors = HashMap::with_capacity(max_colors as usize);
    let first = rgba(&pixels[..channels]);
    let mut previous = first;
    palette.push(first);
    colors.insert(first, 0);
    let mut progress = crate::progress::Counter::pixels(
        "scan-palette", "Checking exact colors", "Counting distinct source colors; this scan can finish early when the palette limit is exceeded.", pixels.len() / channels,
    );
    progress.advance(1);
    // Photographs usually exceed the palette within the first few hundred
    // pixels. Do not reserve a full 8K index buffer for that failed probe.
    // Runs of identical pixels are common in diagrams and backgrounds; neither
    // pass needs a hash lookup for each pixel in a run.
    for chunk in pixels[channels..].chunks(crate::progress::PIXEL_CHUNK * channels) {
        for pixel in chunk.chunks_exact(channels) {
            let color = rgba(pixel);
            if color == previous {
                continue;
            }
            previous = color;
            if let std::collections::hash_map::Entry::Vacant(entry) = colors.entry(color) {
                if palette.len() == max_colors as usize {
                    return Ok(None);
                }
                let index = palette.len() as u8;
                palette.push(color);
                entry.insert(index);
            }
        }
        progress.advance(chunk.len() / channels);
    }
    let mut indices = Vec::new();
    indices
        .try_reserve_exact(pixels.len() / channels)
        .map_err(|_| CompressionError::MemoryLimitExceeded)?;
    previous = first;
    let mut previous_index = 0;
    let mut progress = crate::progress::Counter::pixels(
        "map-exact-palette",
        "Mapping exact colors",
        "Building palette indices while preserving every source color.",
        pixels.len() / channels,
    );
    for chunk in pixels.chunks(crate::progress::PIXEL_CHUNK * channels) {
        indices.extend(chunk.chunks_exact(channels).map(|pixel| {
            let color = rgba(pixel);
            if color != previous {
                previous_index = colors[&color];
                previous = color;
            }
            previous_index
        }));
        progress.advance(chunk.len() / channels);
    }
    Ok(Some(IndexedPixels { palette, indices }))
}
