use crate::error::{CompressionError, Result};
use js_sys::{Array, Object, Uint8Array};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

// js_sys::global resolves the host global in browsers, workers and Node.
#[cfg(target_arch = "wasm32")]
fn get_ffmpeg_object() -> Option<JsValue> {
    js_sys::Reflect::get(&js_sys::global(), &"__ffmpeg__".into())
        .ok()
        .filter(|value| !value.is_undefined() && !value.is_null())
}

#[cfg(not(target_arch = "wasm32"))]
fn get_ffmpeg_object() -> Option<JsValue> {
    None
}

pub fn is_ffmpeg_available() -> bool {
    let ffmpeg = match get_ffmpeg_object() {
        Some(f) => f,
        None => return false,
    };

    if let Ok(is_available) = js_sys::Reflect::get(&ffmpeg, &"isAvailable".into()) {
        if is_available.is_function() {
            if let Ok(result) = is_available
                .unchecked_ref::<js_sys::Function>()
                .call0(&ffmpeg)
            {
                return result.as_bool().unwrap_or(false);
            }
        }
    }

    false
}

/// Ask an installed bridge about its output-option rules and optional codec inventory.
/// Custom bridges without this hook keep the original execution-only contract.
pub(crate) fn validate_ffmpeg_args(args: &[String]) -> Result<()> {
    let Some(ffmpeg) = get_ffmpeg_object() else {
        return Ok(());
    };
    let Ok(validate) = js_sys::Reflect::get(&ffmpeg, &"validateArgs".into()) else {
        return Ok(());
    };
    if !validate.is_function() {
        return Ok(());
    }
    let args: Array = args.iter().map(JsValue::from).collect();
    let value = validate
        .unchecked_ref::<js_sys::Function>()
        .call1(&ffmpeg, &args)
        .map_err(|error| CompressionError::InvalidConfig {
            field: "ffmpeg".into(),
            reason: crate::error::js_error_message(&error),
        })?;
    if let Some(reason) = value.as_string() {
        return Err(CompressionError::InvalidConfig {
            field: "ffmpeg".into(),
            reason,
        });
    }
    Ok(())
}

pub async fn execute_ffmpeg(input: &[u8], args: &[String]) -> Result<Vec<u8>> {
    // A decoded intermediate (e.g. an HEIF still as PNG) can exceed the source.
    execute(input, args, None)
        .await?
        .ok_or_else(|| CompressionError::FfmpegFailed {
            detail: "bridge did not return decoded data".into(),
        })
}

pub(crate) async fn encode_media(input: &[u8], args: &[String]) -> Result<Option<Vec<u8>>> {
    encode_bounded(input, args, input.len()).await
}

pub(crate) async fn encode_bounded(
    input: &[u8],
    args: &[String],
    limit: usize,
) -> Result<Option<Vec<u8>>> {
    execute(input, args, Some(limit)).await
}

async fn execute(input: &[u8], args: &[String], limit: Option<usize>) -> Result<Option<Vec<u8>>> {
    if input.is_empty() {
        return Err(CompressionError::InvalidInput {
            reason: "FFmpeg input must not be empty".into(),
        });
    }
    if !is_ffmpeg_available() {
        return Err(CompressionError::FfmpegUnavailable);
    }
    let ffmpeg = get_ffmpeg_object().ok_or(CompressionError::FfmpegUnavailable)?;

    // The JS copy belongs exclusively to this job. An owned bridge may transfer
    // it to a worker, and can skip reading a rejected output back from disk.
    let owned = js_sys::Reflect::get(&ffmpeg, &"executeOwned".into())
        .ok()
        .filter(|f| f.is_function());
    let execute_fn = match &owned {
        Some(f) => f.clone(),
        None => js_sys::Reflect::get(&ffmpeg, &"execute".into())
            .map_err(|_| CompressionError::FfmpegUnavailable)?,
    };

    if !execute_fn.is_function() {
        return Err(CompressionError::FfmpegUnavailable);
    }

    let js_args: Array = args.iter().map(JsValue::from).collect();
    let input_array = Uint8Array::from(input);
    let function = execute_fn.unchecked_ref::<js_sys::Function>();
    let promise = if let (Some(_), Some(max)) = (&owned, limit) {
        function.call3(&ffmpeg, &js_args, &input_array, &(max as f64).into())
    } else {
        function.call2(&ffmpeg, &js_args, &input_array)
    }
    .map_err(|e| CompressionError::FfmpegFailed {
        detail: format!("execute: {}", crate::error::js_error_message(&e)),
    })?;
    drop(input_array);

    let result = JsFuture::from(js_sys::Promise::resolve(&promise))
        .await
        .map_err(|e| CompressionError::FfmpegFailed {
            detail: crate::error::js_error_message(&e),
        })?;

    if let Ok(error) = js_sys::Reflect::get(&result, &"error".into()) {
        if !error.is_undefined() && !error.is_null() {
            return Err(CompressionError::FfmpegFailed {
                detail: crate::error::js_error_message(&error),
            });
        }
    }
    if owned.is_some()
        && limit.is_some()
        && js_sys::Reflect::get(&result, &"retained".into())
            .ok()
            .and_then(|v| v.as_bool())
            == Some(true)
    {
        return Ok(None);
    }

    let output = js_sys::Reflect::get(&result, &"data".into()).map_err(|_| {
        CompressionError::FfmpegFailed {
            detail: "missing output data".to_string(),
        }
    })?;

    let output_array =
        output
            .dyn_ref::<Uint8Array>()
            .ok_or_else(|| CompressionError::FfmpegFailed {
                detail: "invalid output format".to_string(),
            })?;

    if output_array.length() == 0 {
        return Err(CompressionError::FfmpegFailed {
            detail: "empty output".into(),
        });
    }
    let output_len = output_array.length() as usize;
    if limit.is_some_and(|max| output_len > max) {
        return Ok(None);
    }
    if output_len > (crate::compression::image::memory_budget() / 4) as usize {
        return Err(CompressionError::MemoryLimitExceeded);
    }
    let mut data = Vec::new();
    data.try_reserve_exact(output_len)
        .map_err(|_| CompressionError::MemoryLimitExceeded)?;
    data.resize(output_len, 0);
    output_array.copy_to(&mut data);
    Ok(Some(data))
}

pub fn build_ffmpeg_input_file(data: &[u8], filename: &str) -> JsValue {
    let obj = Object::new();
    let _ = js_sys::Reflect::set(&obj, &"name".into(), &filename.into());
    let _ = js_sys::Reflect::set(&obj, &"data".into(), &Uint8Array::from(data));
    obj.into()
}
