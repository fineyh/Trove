//! HEIC through the system decoder (ADR-060).
//!
//! WebView2 can't show HEIC. Windows can, when the HEIF Image Extension and
//! HEVC Video Extension are installed — the same pieces the Photos app uses,
//! and the HEVC part runs on the GPU. We ask WIC for the pixels and hand them
//! back as an uncompressed BMP: no encode step here, and the WebView decodes
//! a BMP almost for free.
//!
//! Without the extensions (or off Windows) this returns an error and the
//! front end falls back to its WASM decoder.
//!
//! The same route also makes the JPEG previews phones get (ADR-069), for
//! every format WIC can read, not just HEIC.

use std::path::Path;

/// A decoded picture: the BMP bytes, and the original's upright size (the
/// BMP may be smaller when `max_edge` asked for it).
pub struct Decoded {
    pub bmp: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

#[cfg(windows)]
pub fn decode_bmp(path: &Path, max_edge: Option<u32>) -> Result<Decoded, String> {
    imp::decode_bmp(path, max_edge).map_err(|e| e.message())
}

#[cfg(not(windows))]
pub fn decode_bmp(_path: &Path, _max_edge: Option<u32>) -> Result<Decoded, String> {
    Err("no system HEIC decoder".into())
}

/// Any picture WIC can read, upright and at most `max_edge` long, as a JPEG
/// (ADR-069). Keeps the original's colour profile; carries no other metadata,
/// so a photo's location doesn't travel with it.
#[cfg(windows)]
pub fn encode_jpeg(path: &Path, max_edge: u32, quality: f32) -> Result<Vec<u8>, String> {
    imp::encode_jpeg(path, max_edge, quality).map_err(|e| e.message())
}

#[cfg(not(windows))]
#[cfg_attr(not(debug_assertions), allow(dead_code))]
pub fn encode_jpeg(_path: &Path, _max_edge: u32, _quality: f32) -> Result<Vec<u8>, String> {
    Err("no system JPEG encoder".into())
}

/// Size after fitting `w`×`h` inside `max` on the long edge (never upscales).
fn fit(w: u32, h: u32, max: u32) -> (u32, u32) {
    let long = w.max(h);
    if max == 0 || long <= max {
        return (w, h);
    }
    let s = max as f64 / long as f64;
    (((w as f64 * s).round() as u32).max(1), ((h as f64 * s).round() as u32).max(1))
}

/// `fit` for a phone's screen, where a long screenshot is as wide as the
/// screen, not as high: its short side keeps half of `max`.
#[cfg_attr(not(windows), allow(dead_code))]
fn fit_phone(w: u32, h: u32, max: u32) -> (u32, u32) {
    /// A JPEG can't be longer than 65535, and memory runs out before that.
    const LONGEST: f64 = 16_000.0;
    let (short, long) = (w.min(h) as f64, w.max(h) as f64);
    let by_short = long * (max as f64 / 2.0 / short).min(1.0);
    fit(w, h, (max as f64).max(by_short.min(LONGEST)).round() as u32)
}

/// A top-down 24-bit BMP around rows that are already BGR, 4-byte padded.
fn bmp_header(w: u32, h: u32, data_len: usize) -> [u8; 54] {
    let mut b = [0u8; 54];
    let file_len = 54 + data_len as u32;
    b[0..2].copy_from_slice(b"BM");
    b[2..6].copy_from_slice(&file_len.to_le_bytes());
    b[10..14].copy_from_slice(&54u32.to_le_bytes());
    b[14..18].copy_from_slice(&40u32.to_le_bytes());
    b[18..22].copy_from_slice(&(w as i32).to_le_bytes());
    // Negative height = rows run top to bottom, as WIC gives them.
    b[22..26].copy_from_slice(&(-(h as i32)).to_le_bytes());
    b[26..28].copy_from_slice(&1u16.to_le_bytes());
    b[28..30].copy_from_slice(&24u16.to_le_bytes());
    b[34..38].copy_from_slice(&(data_len as u32).to_le_bytes());
    b
}

fn stride(w: u32) -> u32 {
    (w * 3 + 3) & !3
}

#[cfg(windows)]
mod imp {
    use super::{bmp_header, fit, fit_phone, stride, Decoded};
    use std::cell::RefCell;
    use std::path::Path;
    use windows::core::{Interface, Result, HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{GENERIC_READ, HGLOBAL};
    use windows::Win32::Graphics::Imaging::*;
    use windows::Win32::System::Com::StructuredStorage::{
        CreateStreamOnHGlobal, IPropertyBag2, PropVariantClear, PROPBAG2, PROPVARIANT,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, STREAM_SEEK_END, STREAM_SEEK_SET};
    use windows::Win32::System::Variant::{VARIANT, VT_UI2};

    thread_local! {
        static FACTORY: RefCell<Option<IWICImagingFactory>> = const { RefCell::new(None) };
    }

    fn factory() -> Result<IWICImagingFactory> {
        FACTORY.with(|f| {
            if let Some(x) = f.borrow().as_ref() {
                return Ok(x.clone());
            }
            // Our own worker threads: join the MTA once. A thread that is
            // already in an apartment just keeps it.
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            let x: IWICImagingFactory =
                unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)? };
            *f.borrow_mut() = Some(x.clone());
            Ok(x)
        })
    }

    /// EXIF-style orientation (1–8). The HEIF decoder hands back pixels as
    /// stored; turning them upright is ours to do.
    fn orientation(frame: &IWICBitmapFrameDecode) -> u16 {
        let Ok(reader) = (unsafe { frame.GetMetadataQueryReader() }) else {
            return 1;
        };
        for q in ["System.Photo.Orientation", "/ifd/{ushort=274}"] {
            let mut pv = PROPVARIANT::default();
            let name = HSTRING::from(q);
            if unsafe { reader.GetMetadataByName(PCWSTR(name.as_ptr()), &mut pv) }.is_ok() {
                let v = unsafe {
                    let inner = &pv.Anonymous.Anonymous;
                    (inner.vt == VT_UI2).then(|| inner.Anonymous.uiVal)
                };
                unsafe {
                    let _ = PropVariantClear(&mut pv);
                }
                if let Some(v @ 1..=8) = v {
                    return v;
                }
            }
        }
        1
    }

    fn transform(o: u16) -> WICBitmapTransformOptions {
        match o {
            2 => WICBitmapTransformFlipHorizontal,
            3 => WICBitmapTransformRotate180,
            4 => WICBitmapTransformFlipVertical,
            5 => WICBitmapTransformOptions(WICBitmapTransformRotate90.0 | WICBitmapTransformFlipHorizontal.0),
            6 => WICBitmapTransformRotate90,
            7 => WICBitmapTransformOptions(WICBitmapTransformRotate270.0 | WICBitmapTransformFlipHorizontal.0),
            8 => WICBitmapTransformRotate270,
            _ => WICBitmapTransformRotate0,
        }
    }

    /// A file opened through WIC: upright, shrunk and converted to 24-bit BGR,
    /// but nothing decoded until someone asks for the pixels.
    struct Source {
        pixels: IWICFormatConverter,
        frame: IWICBitmapFrameDecode,
        /// The original's upright size.
        width: u32,
        height: u32,
    }

    fn open(f: &IWICImagingFactory, path: &Path, size: impl Fn(u32, u32) -> (u32, u32)) -> Result<Source> {
        let wpath = HSTRING::from(path.as_os_str());
        unsafe {
            let dec = f.CreateDecoderFromFilename(
                PCWSTR(wpath.as_ptr()),
                None,
                GENERIC_READ,
                WICDecodeMetadataCacheOnDemand,
            )?;
            let frame = dec.GetFrame(0)?;
            let o = orientation(&frame);
            let mut src: IWICBitmapSource = frame.cast()?;
            let (mut ow, mut oh) = (0, 0);
            src.GetSize(&mut ow, &mut oh)?;

            let (w, h) = size(ow, oh);
            if (w, h) != (ow, oh) {
                let s = f.CreateBitmapScaler()?;
                s.Initialize(&src, w, h, WICBitmapInterpolationModeFant)?;
                src = s.cast()?;
            }
            if o != 1 {
                // Turning reads the source in columns. A JPEG straight from
                // the decoder starts over for each of them (32 s for 12 MP),
                // so hold the shrunk picture in memory first.
                src = f.CreateBitmapFromSource(&src, WICBitmapCacheOnLoad)?.cast()?;
                let r = f.CreateBitmapFlipRotator()?;
                r.Initialize(&src, transform(o))?;
                src = r.cast()?;
            }
            let conv = f.CreateFormatConverter()?;
            conv.Initialize(
                &src,
                &GUID_WICPixelFormat24bppBGR,
                WICBitmapDitherTypeNone,
                None,
                0.0,
                WICBitmapPaletteTypeCustom,
            )?;
            // A quarter turn swaps the sides.
            let (width, height) = if o >= 5 { (oh, ow) } else { (ow, oh) };
            Ok(Source { pixels: conv, frame, width, height })
        }
    }

    pub fn decode_bmp(path: &Path, max_edge: Option<u32>) -> Result<Decoded> {
        let f = factory()?;
        let src = open(&f, path, |w, h| max_edge.map_or((w, h), |max| fit(w, h, max)))?;
        unsafe {
            let (mut w, mut h) = (0, 0);
            src.pixels.GetSize(&mut w, &mut h)?;
            let st = stride(w);
            let data_len = st as usize * h as usize;
            let mut out = vec![0u8; 54 + data_len];
            out[..54].copy_from_slice(&bmp_header(w, h, data_len));
            src.pixels.CopyPixels(std::ptr::null(), st, &mut out[54..])?;
            Ok(Decoded { bmp: out, width: src.width, height: src.height })
        }
    }

    /// The picture's embedded colour profiles (iPhone photos are Display P3;
    /// without it they come out washed out). Empty when it has none.
    fn color_contexts(
        f: &IWICImagingFactory,
        frame: &IWICBitmapFrameDecode,
    ) -> Result<Vec<Option<IWICColorContext>>> {
        unsafe {
            let mut n = 0u32;
            frame.GetColorContexts(&mut [], &mut n)?;
            let mut list = Vec::with_capacity(n as usize);
            for _ in 0..n {
                list.push(Some(f.CreateColorContext()?));
            }
            if n > 0 {
                frame.GetColorContexts(&mut list, &mut n)?;
            }
            Ok(list)
        }
    }

    pub fn encode_jpeg(path: &Path, max_edge: u32, quality: f32) -> Result<Vec<u8>> {
        let f = factory()?;
        let src = open(&f, path, |w, h| fit_phone(w, h, max_edge))?;
        unsafe {
            let (mut w, mut h) = (0, 0);
            src.pixels.GetSize(&mut w, &mut h)?;

            let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
            let enc = f.CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())?;
            enc.Initialize(&stream, WICBitmapEncoderNoCache)?;
            let mut frame: Option<IWICBitmapFrameEncode> = None;
            let mut props: Option<IPropertyBag2> = None;
            enc.CreateNewFrame(&mut frame, &mut props)?;
            let frame = frame.ok_or_else(windows::core::Error::empty)?;
            if let Some(props) = &props {
                let mut name = HSTRING::from("ImageQuality").to_vec();
                name.push(0);
                let opt = PROPBAG2 { pstrName: PWSTR(name.as_mut_ptr()), ..Default::default() };
                props.Write(1, &opt, &VARIANT::from(quality))?;
            }
            frame.Initialize(props.as_ref())?;
            frame.SetSize(w, h)?;
            let mut fmt = GUID_WICPixelFormat24bppBGR;
            frame.SetPixelFormat(&mut fmt)?;
            // A profile we can't carry over costs some colour, not the picture.
            if let Ok(ctx) = color_contexts(&f, &src.frame) {
                if !ctx.is_empty() {
                    let _ = frame.SetColorContexts(&ctx);
                }
            }
            frame.WriteSource(&src.pixels, std::ptr::null())?;
            frame.Commit()?;
            enc.Commit()?;

            let mut len = 0u64;
            stream.Seek(0, STREAM_SEEK_END, Some(&mut len))?;
            stream.Seek(0, STREAM_SEEK_SET, None)?;
            let mut out = vec![0u8; len as usize];
            let mut read = 0u32;
            stream.Read(out.as_mut_ptr().cast(), out.len() as u32, Some(&mut read)).ok()?;
            out.truncate(read as usize);
            Ok(out)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_never_upscales() {
        assert_eq!(fit(4032, 3024, 640), (640, 480));
        assert_eq!(fit(3024, 4032, 640), (480, 640));
        assert_eq!(fit(300, 200, 640), (300, 200));
        assert_eq!(fit(300, 200, 0), (300, 200));
        assert_eq!(fit_phone(4032, 3024, 2560), (2560, 1920));
        assert_eq!(fit_phone(1179, 9000, 2560), (1179, 9000), "a long screenshot stays readable");
        assert_eq!(fit_phone(2000, 40_000, 2560), (800, 16_000));
        assert_eq!(fit_phone(300, 200, 2560), (300, 200));
    }

    #[test]
    fn header_is_top_down_24bit() {
        let h = bmp_header(3, 2, stride(3) as usize * 2);
        assert_eq!(&h[0..2], b"BM");
        assert_eq!(stride(3), 12);
        assert_eq!(i32::from_le_bytes(h[22..26].try_into().unwrap()), -2);
        assert_eq!(u16::from_le_bytes(h[28..30].try_into().unwrap()), 24);
        assert_eq!(u32::from_le_bytes(h[2..6].try_into().unwrap()), 54 + 24);
    }

    /// `TROVE_JPEG_DIR`: time the preview of every picture in a folder.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn jpeg_samples() {
        let Ok(dir) = std::env::var("TROVE_JPEG_DIR") else { return };
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let t = std::time::Instant::now();
            let r = encode_jpeg(&e.path(), 2560, 0.85).map(|j| j.len());
            println!("{:?} {r:?} in {:?}", e.file_name(), t.elapsed());
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_picture_becomes_a_small_jpeg() {
        let (w, h) = (3000u32, 1500u32);
        let data = vec![0x80u8; (stride(w) * h) as usize];
        let mut bmp = bmp_header(w, h, data.len()).to_vec();
        bmp.extend_from_slice(&data);
        let p = std::env::temp_dir().join(format!("trove-jpeg-{}.bmp", std::process::id()));
        std::fs::write(&p, bmp).unwrap();
        let jpeg = encode_jpeg(&p, 1000, 0.85);
        let size = decode_size(&p, jpeg.as_deref().unwrap());
        let _ = std::fs::remove_file(&p);
        assert!(jpeg.unwrap().starts_with(&[0xff, 0xd8, 0xff]));
        assert_eq!(size, (1000, 500));
        assert!(encode_jpeg(Path::new("no-such-file.jpg"), 1000, 0.85).is_err());
    }

    /// How phones store an upright photo: sideways, with a note to turn it.
    #[cfg(windows)]
    #[test]
    fn a_sideways_jpeg_is_turned_quickly() {
        let (w, h) = (4000u32, 3000u32);
        let data = vec![0x80u8; (stride(w) * h) as usize];
        let mut bmp = bmp_header(w, h, data.len()).to_vec();
        bmp.extend_from_slice(&data);
        let p = std::env::temp_dir().join(format!("trove-turn-{}.bmp", std::process::id()));
        std::fs::write(&p, bmp).unwrap();
        let plain = encode_jpeg(&p, w, 0.85).unwrap();
        // EXIF with one tag: orientation (0x0112) = 6.
        let exif = b"\xff\xe1\x00\x22Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        std::fs::write(&p, [&plain[..2], exif, &plain[2..]].concat()).unwrap();
        let t = std::time::Instant::now();
        let turned = encode_jpeg(&p, 2000, 0.85);
        let took = t.elapsed();
        let size = decode_size(&p, turned.as_deref().unwrap());
        let _ = std::fs::remove_file(&p);
        assert_eq!(size, (1500, 2000));
        assert!(took.as_secs() < 5, "{took:?}");
    }

    /// Size of an encoded picture, read back through the decoder.
    #[cfg(windows)]
    fn decode_size(near: &Path, bytes: &[u8]) -> (u32, u32) {
        let p = near.with_extension("jpg");
        std::fs::write(&p, bytes).unwrap();
        let d = decode_bmp(&p, None).unwrap();
        let _ = std::fs::remove_file(&p);
        (d.width, d.height)
    }

    /// Point `TROVE_HEIC_SAMPLE` at a real HEIC to time the system decoder:
    /// `cargo test heic::tests::sample -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn sample() {
        let Ok(p) = std::env::var("TROVE_HEIC_SAMPLE") else { return };
        for max in [None, Some(640), None, None, Some(640)] {
            let t = std::time::Instant::now();
            let d = decode_bmp(Path::new(&p), max).expect("decode");
            let bmp = d.bmp;
            println!("original {}x{}", d.width, d.height);
            let w = i32::from_le_bytes(bmp[18..22].try_into().unwrap());
            let h = -i32::from_le_bytes(bmp[22..26].try_into().unwrap());
            println!("max={max:?} {w}x{h} {} bytes in {:?}", bmp.len(), t.elapsed());
            if let Ok(out) = std::env::var("TROVE_HEIC_OUT") {
                std::fs::write(format!("{out}-{}.bmp", max.unwrap_or(0)), &bmp).unwrap();
            }
        }
    }
}
