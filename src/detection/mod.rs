mod mime;

pub use mime::*;

use serde::{Deserialize, Serialize};

// Limit work on malformed containers with millions of empty metadata records.
pub(crate) const MAX_HEADER_ENTRIES: usize = 16_384;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileFormat {
    // Images
    Png,
    Jpeg,
    Webp,
    Avif,
    Gif,
    Bmp,
    Tiff,
    Ico,
    Svg,
    Heic,
    Pbm,
    Pgm,
    Ppm,
    Pam,
    Qoi,
    Tga,
    Farbfeld,
    // Audio
    Mp3,
    Wav,
    Flac,
    Ogg,
    Aac,
    Opus,
    Ac3,
    Aiff,
    Amr,
    Wma,
    M4a,
    Mp2,
    Eac3,
    Au,
    Caf,
    WavPack,
    Ape,
    Tta,
    // Video
    Mp4,
    Webm,
    Mov,
    Avi,
    Mkv,
    Wmv,
    Flv,
    Mpeg,
    MpegTs,
    Ogv,
    #[serde(rename = "3gp")]
    ThreeGp,
    Ivf,
    // Lossless file compression
    Gzip,
    Pdf,
    Zip,
    Tar,
    Bzip2,
    Xz,
    Zstd,
    SevenZip,
    Rar,
    Unknown,
}

impl FileFormat {
    pub fn detect(data: &[u8]) -> Self {
        Self::detect_parts(data, data)
    }

    /// Most signatures fit in a short prefix. An inconclusive variable-length
    /// header must be rechecked with the full file, not guessed from a filename.
    pub(crate) fn detect_preview(prefix: &[u8], suffix: &[u8]) -> Option<Self> {
        if prefix.starts_with(b"OggS") {
            let probe = probe_ogg(prefix);
            return (!probe.incomplete).then_some(probe.format);
        }
        let format = Self::detect_parts(prefix, suffix);
        let incomplete = match format {
            Self::Mkv => ebml_doctype(prefix).is_none(),
            Self::Wmv | Self::Wma => prefix.get(16..24).is_some_and(|size| {
                u64::from_le_bytes(size.try_into().expect("eight-byte ASF size"))
                    > prefix.len() as u64
            }),
            Self::Mov => prefix.get(4..8) != Some(b"ftyp"),
            Self::Unknown => {
                probe_svg(prefix).is_none()
                    || prefix.starts_with(b"ID3")
                    || matches!(
                        prefix.get(4..8),
                        Some(b"free" | b"skip" | b"wide" | b"mdat" | b"moov" | b"ftyp")
                    )
            }
            _ => false,
        };
        (!incomplete).then_some(format)
    }

    fn detect_parts(data: &[u8], suffix: &[u8]) -> Self {
        if data.len() < 2 {
            return Self::Unknown;
        }

        if data.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Self::Png;
        }

        match data {
            [0xff, 0xd8, 0xff, ..] => return Self::Jpeg,
            [0, 0, 1, 0, ..] => return Self::Ico,
            [0x1f, 0x8b, 8, ..] => return Self::Gzip,
            [0x28, 0xb5, 0x2f, 0xfd, ..] => return Self::Zstd,
            [b'P', b'K', 3, 4, ..] | [b'P', b'K', 5, 6, ..] | [b'P', b'K', 7, 8, ..] => {
                return Self::Zip
            }
            [b'B', b'Z', b'h', b'1'..=b'9', ..] => return Self::Bzip2,
            [b'P', kind @ b'1'..=b'7', space, ..] if space.is_ascii_whitespace() => {
                return match kind {
                    b'1' | b'4' => Self::Pbm,
                    b'2' | b'5' => Self::Pgm,
                    b'3' | b'6' => Self::Ppm,
                    _ => Self::Pam,
                };
            }
            _ => {}
        }
        match data.get(..4) {
            Some(b"RIFF" | b"RF64" | b"BW64") => match data.get(8..12) {
                Some(b"WEBP") => return Self::Webp,
                Some(b"WAVE") => return Self::Wav,
                Some(b"AVI ") => return Self::Avi,
                _ => {}
            },
            Some(b"II*\0" | b"MM\0*" | b"II+\0" | b"MM\0+") => return Self::Tiff,
            Some(b"qoif") => return Self::Qoi,
            Some(b".snd") => return Self::Au,
            Some(b"caff") if data.get(4..6) == Some(b"\0\x01") => return Self::Caf,
            Some(b"DKIF") if data.get(4..8) == Some(b"\0\0\x20\0") => return Self::Ivf,
            Some(b"OggS") => return probe_ogg(data).format,
            _ => {}
        }
        if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
            return Self::Gif;
        }
        if data.starts_with(b"BM")
            && data.get(14..18).is_some_and(|dib| {
                matches!(dib, [12 | 16 | 40 | 52 | 56 | 64 | 108 | 124, 0, 0, 0])
            })
        {
            return Self::Bmp;
        }
        if data.starts_with(b"farbfeld") {
            return Self::Farbfeld;
        }
        // Earlier Targa versions have no reliable magic. Do not guess from dimensions.
        if data.len() >= 44 && suffix.ends_with(b"TRUEVISION-XFILE.\0") {
            return Self::Tga;
        }
        if data.starts_with(b"%PDF-") {
            return Self::Pdf;
        }
        if data.starts_with(b"\xfd7zXZ\0") {
            return Self::Xz;
        }
        if data.starts_with(b"7z\xbc\xaf\x27\x1c") {
            return Self::SevenZip;
        }
        if data.starts_with(b"Rar!\x1a\x07") {
            return Self::Rar;
        }
        if data.get(257..262) == Some(b"ustar") {
            return Self::Tar;
        }

        // Check both the major and compatible brands; mif1 alone is not AVIF.
        if let Some(format) = detect_isobmff(data) {
            return format;
        }

        // SVG root following an optional XML prolog
        if probe_svg(data) == Some(true) {
            return Self::Svg;
        }

        if let Some(format) = detect_audio(data) {
            return format;
        }

        if data.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
            if ebml_doctype(data) == Some(b"webm") {
                return Self::Webm;
            }
            return Self::Mkv;
        }

        // TS, Blu-ray M2TS and Reed-Solomon protected transport streams.
        if [(0, 188), (4, 192), (0, 204)]
            .iter()
            .any(|(start, stride)| {
                (0..4).all(|i| {
                    let offset = start + stride * i;
                    data.get(offset..offset + 4)
                        .is_some_and(|h| h[0] == 0x47 && h[3] & 0x30 != 0)
                })
            })
        {
            return Self::MpegTs;
        }

        // ASF/WMV/WMA: ASF header GUID
        if data.len() >= 16
            && data.starts_with(&[
                0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11, 0xA6, 0xD9, 0x00, 0xAA, 0x00, 0x62,
                0xCE, 0x6C,
            ])
        {
            return detect_asf(data);
        }

        // FLV: FLV + version
        if data.starts_with(b"FLV\x01") {
            return Self::Flv;
        }

        // MPEG-1/2: Pack start code 0x000001BA or video start code 0x000001B3
        if data.starts_with(&[0, 0, 1, 0xBA]) || data.starts_with(&[0, 0, 1, 0xB3]) {
            return Self::Mpeg;
        }

        Self::Unknown
    }

    pub fn requires_ffmpeg(&self) -> bool {
        self.is_audio() || self.is_video() || matches!(self, Self::Avif | Self::Heic)
    }

    /// Legacy format-level hint; inspect FileAnalysis for detected animation.
    pub fn is_animated(&self) -> bool {
        matches!(
            self,
            Self::Gif | Self::Webp | Self::Png | Self::Avif | Self::Heic
        )
    }
}

/// Skip a single well-formed ID3v2 tag, including a v2.4 footer if present.
pub(crate) fn audio_payload(data: &[u8]) -> &[u8] {
    if !data.starts_with(b"ID3") || data.len() < 10 || !(2..=4).contains(&data[3]) {
        return data;
    }
    let size = &data[6..10];
    if size.iter().any(|v| v & 0x80 != 0) {
        return data;
    }
    let length = size.iter().fold(0usize, |n, v| (n << 7) | usize::from(*v));
    let footer = usize::from(data[3] == 4 && data[5] & 0x10 != 0) * 10;
    data.get(10 + length + footer..).unwrap_or(data)
}

fn detect_audio(data: &[u8]) -> Option<FileFormat> {
    use FileFormat::*;
    let data = audio_payload(data);
    match data.get(..4)? {
        b"fLaC" => return Some(Flac),
        b"wvpk" => return Some(WavPack),
        b"MAC "
            if data.len() >= 6
                && (3000..=5000).contains(&u16::from_le_bytes([data[4], data[5]])) =>
        {
            return Some(Ape)
        }
        b"TTA1" => return Some(Tta),
        b"ADIF" => return Some(Aac),
        b"FORM" if matches!(data.get(8..12), Some(b"AIFF" | b"AIFC")) => return Some(Aiff),
        _ => {}
    }
    if data.starts_with(b"#!AMR") {
        return Some(Amr);
    }
    if data.starts_with(b"\x0b\x77") && data.len() >= 7 {
        return match data[5] >> 3 {
            0..=10 => Some(Ac3),
            11..=16 => Some(Eac3),
            _ => None,
        };
    }
    if data[0] != 0xff || data[1] & 0xe0 != 0xe0 {
        return None;
    }
    // Distinguish ADTS from MPEG audio; reserved fields also occur in binary data.
    if data[1] & 0xf6 == 0xf0 && data.len() >= 7 && (data[2] >> 2) & 15 <= 12 {
        return Some(Aac);
    }
    if data[1] & 0x18 == 8 || data[2] & 0xf0 == 0xf0 || data[2] & 0x0c == 0x0c {
        return None;
    }
    match data[1] & 6 {
        2 => Some(Mp3),
        4 => Some(Mp2),
        _ => None,
    }
}

pub(crate) struct OggProbe<'a> {
    format: FileFormat,
    incomplete: bool,
    pub(crate) audio_header: Option<&'a [u8]>,
}

// A Skeleton index or other stream can precede the wanted codec. Use the same
// beginning-of-stream pages for signature detection and audio metadata.
pub(crate) fn probe_ogg(mut data: &[u8]) -> OggProbe<'_> {
    let mut probe = OggProbe {
        format: FileFormat::Ogg,
        incomplete: false,
        audio_header: None,
    };
    for _ in 0..64 {
        if data.len() < 27 {
            probe.incomplete = true;
            break;
        }
        if !data.starts_with(b"OggS\0") || data[5] & 3 != 2 {
            break;
        }
        let start = 27 + usize::from(data[26]);
        let Some(lacing) = data.get(27..start) else {
            probe.incomplete = true;
            break;
        };
        let length: usize = lacing.iter().map(|n| usize::from(*n)).sum();
        let Some(payload) = data.get(start..start + length) else {
            probe.incomplete = true;
            break;
        };
        // Every field we read fits in the first lacing segment. Never use
        // bytes belonging to the next packet or the following page.
        let header = &payload[..usize::from(lacing.first().copied().unwrap_or(0))];
        if header.starts_with(b"\x80theora")
            || header.starts_with(b"\x01video")
            || header.starts_with(b"BBCD")
        {
            probe.format = FileFormat::Ogv;
            break;
        }
        if header.starts_with(b"OpusHead") && probe.format != FileFormat::Opus {
            probe.format = FileFormat::Opus;
            probe.audio_header = Some(header);
        } else if header.starts_with(b"\x01vorbis") && probe.audio_header.is_none() {
            probe.audio_header = Some(header);
        }
        data = &data[start + length..];
    }
    probe
}

/// Iterate only the declared FileTypeBox, excluding the minor-version field.
pub(crate) fn isobmff_brands(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    let payload = (|| {
        let mut data = data;
        // Padding and a media-data box may precede ftyp. Walk box boundaries,
        // rather than searching arbitrary compressed bytes for a brand string.
        for _ in 0..32 {
            if data.get(4..8)? == b"ftyp" {
                break;
            }
            if !matches!(
                data.get(4..8)?,
                b"free" | b"skip" | b"wide" | b"mdat" | b"moov"
            ) {
                return None;
            }
            let length = isobmff_box_length(data)?;
            data = data.get(length..)?;
        }
        if data.get(4..8)? != b"ftyp" {
            return None;
        }
        let size = u32::from_be_bytes(data.get(..4)?.try_into().ok()?);
        let (header, end) = match size {
            0 => (8, data.len()),
            1 => (
                16,
                usize::try_from(u64::from_be_bytes(data.get(8..16)?.try_into().ok()?)).ok()?,
            ),
            size => (8, size as usize),
        };
        if end < header + 8 || end > data.len() || end - header > MAX_HEADER_ENTRIES * 4 {
            return None;
        }
        data.get(header..end)
    })()
    .unwrap_or_default();
    payload
        .get(..4)
        .into_iter()
        .chain(payload.get(8..).unwrap_or_default().chunks_exact(4))
}

fn isobmff_box_length(data: &[u8]) -> Option<usize> {
    let size = u32::from_be_bytes(data.get(..4)?.try_into().ok()?);
    let (length, minimum) = match size {
        0 => (data.len(), 8),
        1 => (
            usize::try_from(u64::from_be_bytes(data.get(8..16)?.try_into().ok()?)).ok()?,
            16,
        ),
        size => (size as usize, 8),
    };
    (length >= minimum && length <= data.len()).then_some(length)
}

fn detect_isobmff(data: &[u8]) -> Option<FileFormat> {
    let mut fallback = None;
    for brand in isobmff_brands(data) {
        match brand {
            b"avif" | b"avis" => return Some(FileFormat::Avif),
            b"heic" | b"heix" | b"hevc" | b"hevx" | b"heif" => fallback = Some(FileFormat::Heic),
            b"mif1" | b"msf1" => {
                fallback.get_or_insert(FileFormat::Heic);
            }
            b"qt  " if fallback.is_none() || fallback == Some(FileFormat::Mp4) => {
                fallback = Some(FileFormat::Mov);
            }
            b"M4A " | b"M4B " if fallback.is_none() || fallback == Some(FileFormat::Mp4) => {
                fallback = Some(FileFormat::M4a);
            }
            brand if brand.starts_with(b"3gp") && fallback.is_none() => {
                fallback = Some(FileFormat::ThreeGp);
            }
            b"isom" | b"mp41" | b"mp42" | b"M4V " | b"mp71" | b"avc1" | b"iso2" | b"iso3"
            | b"iso4" | b"iso5" | b"iso6" | b"iso7" | b"iso8" | b"iso9" => {
                fallback.get_or_insert(FileFormat::Mp4);
            }
            _ => {}
        }
    }
    // Legacy QuickTime files can omit ftyp entirely.
    fallback.or_else(|| {
        let mut remaining = data;
        for _ in 0..32 {
            let kind = remaining.get(4..8)?;
            let length = isobmff_box_length(remaining)?;
            if kind == b"moov" {
                return Some(FileFormat::Mov);
            }
            if !matches!(kind, b"free" | b"wide" | b"skip" | b"mdat") {
                return None;
            }
            remaining = remaining.get(length..)?;
        }
        None
    })
}

fn ebml_integer(data: &[u8], keep_marker: bool) -> Option<(u64, usize)> {
    let first = *data.first()?;
    if first == 0 {
        return None;
    }
    let length = first.leading_zeros() as usize + 1;
    let bytes = data.get(..length)?;
    let mut value = u64::from(if keep_marker {
        first
    } else {
        first & (0xffu16 >> length) as u8
    });
    for byte in &bytes[1..] {
        value = (value << 8) | u64::from(*byte);
    }
    Some((value, length))
}

fn ebml_doctype(data: &[u8]) -> Option<&[u8]> {
    let (size, length) = ebml_integer(data.get(4..)?, false)?;
    let start = 4 + length;
    let end = start.checked_add(usize::try_from(size).ok()?)?;
    let mut header = data.get(start..end)?;
    for _ in 0..MAX_HEADER_ENTRIES {
        let (id, id_length) = ebml_integer(header, true)?;
        let (size, size_length) = ebml_integer(header.get(id_length..)?, false)?;
        let offset = id_length + size_length;
        let end = offset.checked_add(usize::try_from(size).ok()?)?;
        let value = header.get(offset..end)?;
        if id == 0x4282 {
            return Some(value);
        }
        header = header.get(end..)?;
    }
    None
}

fn detect_asf(data: &[u8]) -> FileFormat {
    // ASF objects have a 16-byte GUID and 8-byte length. Skip their payloads.
    let Some(header_size) = data
        .get(16..24)
        .and_then(|v| v.try_into().ok())
        .map(u64::from_le_bytes)
    else {
        return FileFormat::Wmv;
    };
    let limit = usize::try_from(header_size)
        .unwrap_or(data.len())
        .min(data.len());
    let mut offset = 30usize;
    let mut audio = false;
    for _ in 0..MAX_HEADER_ENTRIES {
        if offset + 24 > limit {
            break;
        }
        let object = &data[offset..limit];
        let length = u64::from_le_bytes(object[16..24].try_into().unwrap());
        let Ok(length) = usize::try_from(length) else {
            break;
        };
        if length < 24 || length > object.len() {
            break;
        }
        // Stream Properties Object GUID, then its Stream Type GUID.
        if object[..16]
            == [
                0x91, 0x07, 0xdc, 0xb7, 0xb7, 0xa9, 0xcf, 0x11, 0x8e, 0xe6, 0, 0xc0, 0x0c, 0x20,
                0x53, 0x65,
            ]
            && length >= 40
        {
            match &object[24..40] {
                [0xc0, 0xef, 0x19, 0xbc, 0x4d, 0x5b, 0xcf, 0x11, 0xa8, 0xfd, 0, 0x80, 0x5f, 0x5c, 0x44, 0x2b] => {
                    return FileFormat::Wmv
                }
                [0x40, 0x9e, 0x69, 0xf8, 0x4d, 0x5b, 0xcf, 0x11, 0xa8, 0xfd, 0, 0x80, 0x5f, 0x5c, 0x44, 0x2b] => {
                    audio = true
                }
                _ => {}
            }
        }
        offset += length;
    }
    if audio {
        FileFormat::Wma
    } else {
        FileFormat::Wmv
    }
}

// None means the prefix ended before the root name. A complete non-SVG root
// (for example, HTML) never needs the rest of the file copied into WASM.
fn probe_svg(data: &[u8]) -> Option<bool> {
    let mut remaining = data.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(data);
    loop {
        remaining = trim_leading_whitespace(remaining);
        let (prefix, terminator): (&[u8], &[u8]) = if remaining.starts_with(b"<?") {
            (b"<?", b"?>")
        } else if remaining.starts_with(b"<!--") {
            (b"<!--", b"-->")
        } else if remaining.starts_with(b"<!DOCTYPE") {
            let mut quote = None;
            let mut depth = 0u32;
            let mut end = None;
            for (i, &byte) in remaining.iter().enumerate().skip(9) {
                if let Some(delimiter) = quote {
                    if byte == delimiter {
                        quote = None;
                    }
                } else {
                    match byte {
                        b'\'' | b'"' => quote = Some(byte),
                        b'[' => depth = depth.saturating_add(1),
                        b']' => depth = depth.saturating_sub(1),
                        b'>' if depth == 0 => {
                            end = Some(i + 1);
                            break;
                        }
                        _ => {}
                    }
                }
            }
            remaining = &remaining[end?..];
            continue;
        } else {
            if remaining.is_empty() {
                return None;
            }
            let Some(name) = remaining.strip_prefix(b"<") else {
                return Some(false);
            };
            let end = name
                .iter()
                .position(|b| b.is_ascii_whitespace() || matches!(b, b'>' | b'/'))?;
            return Some(name[..end].rsplit(|b| *b == b':').next() == Some(b"svg"));
        };
        let end = remaining[prefix.len()..]
            .windows(terminator.len())
            .position(|w| w == terminator)?;
        remaining = &remaining[prefix.len() + end + terminator.len()..];
    }
}

fn trim_leading_whitespace(data: &[u8]) -> &[u8] {
    let mut start = 0;
    while start < data.len()
        && (data[start] == b' '
            || data[start] == b'\t'
            || data[start] == b'\n'
            || data[start] == b'\r')
    {
        start += 1;
    }
    &data[start..]
}

#[derive(Debug, Clone)]
pub struct FileAnalysis {
    pub format: FileFormat,
    pub size: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub has_alpha: Option<bool>,
    pub is_animated: Option<bool>,
    pub frame_count: Option<u32>,
    pub duration_ms: Option<u64>,
    pub bit_depth: Option<u8>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
    pub audio_sample_format: Option<String>,
    pub has_image_grid: bool,
    pub color_type: Option<String>,
    pub has_embedded_images: bool,
    pub embedded_image_count: u32,
}

impl FileAnalysis {
    /// These containers carry more than the single raster our decoder can return.
    pub(crate) fn retain_image(&self) -> bool {
        match self.format {
            FileFormat::Avif | FileFormat::Heic => {
                self.is_animated == Some(true)
                    || self.has_image_grid
                    || self.has_alpha == Some(true)
            }
            FileFormat::Tiff | FileFormat::Ico => self.frame_count.is_some_and(|n| n > 1),
            FileFormat::Png | FileFormat::Webp => self.is_animated == Some(true),
            _ => false,
        }
    }

    pub fn new(format: FileFormat, size: u64) -> Self {
        Self {
            format,
            size,
            width: None,
            height: None,
            has_alpha: None,
            is_animated: None,
            frame_count: None,
            duration_ms: None,
            bit_depth: None,
            sample_rate: None,
            channels: None,
            audio_sample_format: None,
            has_image_grid: false,
            color_type: None,
            has_embedded_images: false,
            embedded_image_count: 0,
        }
    }
}
