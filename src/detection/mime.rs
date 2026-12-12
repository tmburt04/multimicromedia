use super::FileFormat;

pub struct MimeMapping;

use FileFormat::*;

// Canonical registry for detection, form options, and the JS capability list.
// An input here is not necessarily an output encoder.
pub(crate) const IMAGES: &[FileFormat] = &[
    Png, Jpeg, Webp, Avif, Gif, Bmp, Tiff, Ico, Svg, Heic, Pbm, Pgm, Ppm, Pam, Qoi, Tga, Farbfeld,
];
pub(crate) const AUDIO: &[FileFormat] = &[
    Mp3, Wav, Flac, Ogg, Aac, Opus, Ac3, Aiff, Amr, Wma, M4a, Mp2, Eac3, Au, Caf, WavPack, Ape, Tta,
];
pub(crate) const VIDEO: &[FileFormat] = &[
    Mp4, Webm, Mov, Avi, Mkv, Wmv, Flv, Mpeg, MpegTs, Ogv, ThreeGp, Ivf,
];
pub(crate) const FILES: &[FileFormat] =
    &[Gzip, Pdf, Zip, Tar, Bzip2, Xz, Zstd, SevenZip, Rar, Unknown];

impl FileFormat {
    fn labels(self) -> (&'static str, &'static str) {
        match self {
            Png => ("png", "image/png"),
            Jpeg => ("jpg", "image/jpeg"),
            Webp => ("webp", "image/webp"),
            Avif => ("avif", "image/avif"),
            Gif => ("gif", "image/gif"),
            Bmp => ("bmp", "image/bmp"),
            Tiff => ("tiff", "image/tiff"),
            Ico => ("ico", "image/x-icon"),
            Svg => ("svg", "image/svg+xml"),
            Heic => ("heic", "image/heic"),
            Pbm => ("pbm", "image/x-portable-bitmap"),
            Pgm => ("pgm", "image/x-portable-graymap"),
            Ppm => ("ppm", "image/x-portable-pixmap"),
            Pam => ("pam", "image/x-portable-arbitrarymap"),
            Qoi => ("qoi", "image/qoi"),
            Tga => ("tga", "image/x-tga"),
            Farbfeld => ("ff", "image/x-farbfeld"),
            Mp3 => ("mp3", "audio/mpeg"),
            Wav => ("wav", "audio/wav"),
            Flac => ("flac", "audio/flac"),
            Ogg => ("ogg", "audio/ogg"),
            Aac => ("aac", "audio/aac"),
            Opus => ("opus", "audio/opus"),
            Ac3 => ("ac3", "audio/ac3"),
            Aiff => ("aiff", "audio/aiff"),
            Amr => ("amr", "audio/amr"),
            Wma => ("wma", "audio/x-ms-wma"),
            M4a => ("m4a", "audio/mp4"),
            Mp2 => ("mp2", "audio/mp2"),
            Eac3 => ("eac3", "audio/eac3"),
            Au => ("au", "audio/basic"),
            Caf => ("caf", "audio/x-caf"),
            WavPack => ("wv", "audio/x-wavpack"),
            Ape => ("ape", "audio/x-ape"),
            Tta => ("tta", "audio/x-tta"),
            Mp4 => ("mp4", "video/mp4"),
            Webm => ("webm", "video/webm"),
            Mov => ("mov", "video/quicktime"),
            Avi => ("avi", "video/x-msvideo"),
            Mkv => ("mkv", "video/x-matroska"),
            Wmv => ("wmv", "video/x-ms-wmv"),
            Flv => ("flv", "video/x-flv"),
            Mpeg => ("mpg", "video/mpeg"),
            MpegTs => ("ts", "video/mp2t"),
            Ogv => ("ogv", "video/ogg"),
            ThreeGp => ("3gp", "video/3gpp"),
            Ivf => ("ivf", "video/x-ivf"),
            Gzip => ("gz", "application/gzip"),
            Pdf => ("pdf", "application/pdf"),
            Zip => ("zip", "application/zip"),
            Tar => ("tar", "application/x-tar"),
            Bzip2 => ("bz2", "application/x-bzip2"),
            Xz => ("xz", "application/x-xz"),
            Zstd => ("zst", "application/zstd"),
            SevenZip => ("7z", "application/x-7z-compressed"),
            Rar => ("rar", "application/vnd.rar"),
            Unknown => ("bin", "application/octet-stream"),
        }
    }

    pub fn extension(&self) -> &'static str {
        self.labels().0
    }

    pub fn mime_type(&self) -> &'static str {
        self.labels().1
    }

    pub fn from_extension(ext: &str) -> Self {
        match ext
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase()
            .as_str()
        {
            "jpeg" | "jpe" | "jfif" => Jpeg,
            "dib" => Bmp,
            "tif" => Tiff,
            "heif" => Heic,
            "farbfeld" => Farbfeld,
            "wave" => Wav,
            "oga" => Ogg,
            "aif" | "aifc" => Aiff,
            "m4b" => M4a,
            "snd" => Au,
            "wavpack" => WavPack,
            "m4v" | "f4v" => Mp4,
            "qt" => Mov,
            "asf" => Wmv,
            "mpeg" | "mpe" | "m2v" | "mpv" => Mpeg,
            "m2ts" | "mts" | "mpegts" => MpegTs,
            "3gpp" => ThreeGp,
            "gzip" | "svgz" | "tgz" => Gzip,
            name => MimeMapping::formats()
                .find(|f| f.extension() == name)
                .unwrap_or(Unknown),
        }
    }

    pub fn from_mime(mime: &str) -> Self {
        match mime
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "image/jpg" => Jpeg,
            "image/x-bmp" => Bmp,
            "image/vnd.microsoft.icon" => Ico,
            "image/heif" => Heic,
            "image/x-qoi" => Qoi,
            "image/x-targa" => Tga,
            "audio/mp3" => Mp3,
            "audio/wave" | "audio/x-wav" => Wav,
            "audio/x-flac" => Flac,
            "audio/vorbis" => Ogg,
            "audio/x-aac" => Aac,
            "audio/x-m4a" => M4a,
            "audio/vnd.dolby.dd-raw" => Ac3,
            "audio/x-aiff" => Aiff,
            "audio/x-au" => Au,
            "video/avi" => Avi,
            "video/x-ms-asf" => Wmv,
            "application/x-gzip" => Gzip,
            name => MimeMapping::formats()
                .find(|f| f.mime_type() == name)
                .unwrap_or(Unknown),
        }
    }

    pub fn is_image(&self) -> bool {
        IMAGES.contains(self)
    }

    pub fn is_audio(&self) -> bool {
        AUDIO.contains(self)
    }

    pub fn is_video(&self) -> bool {
        VIDEO.contains(self)
    }

    pub fn is_file(&self) -> bool {
        FILES.contains(self)
    }
}

impl MimeMapping {
    pub(crate) fn formats() -> impl Iterator<Item = FileFormat> {
        [IMAGES, AUDIO, VIDEO, FILES].into_iter().flatten().copied()
    }

    pub fn get_all_supported() -> Vec<(&'static str, &'static str, FileFormat)> {
        Self::formats()
            .map(|f| (f.mime_type(), f.extension(), f))
            .chain([
                ("image/jpeg", "jpeg", Jpeg),
                ("image/tiff", "tif", Tiff),
                ("image/heif", "heif", Heic),
            ])
            .collect()
    }

    pub fn image_formats() -> Vec<FileFormat> {
        IMAGES.to_vec()
    }

    pub fn audio_formats() -> Vec<FileFormat> {
        AUDIO.to_vec()
    }

    pub fn video_formats() -> Vec<FileFormat> {
        VIDEO.to_vec()
    }
}
