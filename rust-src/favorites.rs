//! PNG/JPEG favorites travel with the image as embedded metadata. For WebP,
//! GIF, BMP and AVIF we use a Linux user xattr instead of rewriting their
//! containers: this preserves animation, pixels and existing metadata exactly.
//! Xattrs survive renames and restarts and disappear on deletion, but ordinary
//! copies, uploads, backups and some filesystems do not preserve/support them.
//! Unsupported xattrs produce an error rather than silently losing a favorite.
use anyhow::{Context, Result, bail};
use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
use std::{fs, path::Path};

const XATTR: &[u8] = b"user.vice_favorite\0";

fn uses_xattr(input: &[u8]) -> bool {
    let avif = (|| {
        if input.get(4..8)? != b"ftyp" {
            return None;
        }
        let size = u32::from_be_bytes(input.get(..4)?.try_into().ok()?) as usize;
        if size < 16 || size % 4 != 0 {
            return None;
        }
        let ftyp = input.get(..size)?;
        Some(
            matches!(&ftyp[8..12], b"avif" | b"avis")
                || ftyp[16..]
                    .chunks_exact(4)
                    .any(|brand| matches!(brand, b"avif" | b"avis")),
        )
    })()
    .unwrap_or(false);
    input.starts_with(b"RIFF") && input.get(8..12) == Some(b"WEBP")
        || input.starts_with(b"GIF87a")
        || input.starts_with(b"GIF89a")
        || input.starts_with(b"BM")
        || avif
}

fn read_xattr(file: &fs::File) -> Result<bool> {
    let mut value = [0u8; 1];
    // The descriptor pins the inode across renames; the name is NUL terminated.
    let len = unsafe {
        libc::fgetxattr(
            file.as_raw_fd(),
            XATTR.as_ptr().cast(),
            value.as_mut_ptr().cast(),
            value.len(),
        )
    };
    if len < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ENODATA) {
            return Ok(false);
        }
        return Err(err).context("reading favorite extended attribute");
    }
    if len != 1 || !matches!(value[0], b'0' | b'1') {
        bail!("invalid favorite extended attribute");
    }
    Ok(value[0] == b'1')
}

fn write_xattr(file: &fs::File, favorite: bool) -> Result<()> {
    let value = [if favorite { b'1' } else { b'0' }];
    let result = unsafe {
        libc::fsetxattr(
            file.as_raw_fd(),
            XATTR.as_ptr().cast(),
            value.as_ptr().cast(),
            value.len(),
            0,
        )
    };
    if result < 0 {
        return Err(std::io::Error::last_os_error()).context("writing favorite extended attribute");
    }
    Ok(())
}

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const MARK: &[u8] = b"vice_favorite\0";
const JPEG_MARK: &[u8] = b"vice_favorite=1";

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb88320 & (0u32.wrapping_sub(crc & 1)));
        }
    }
    !crc
}

/// Rewrite only our metadata block; retain image pixels and all other metadata.
pub fn image_marker(input: &[u8], desired: Option<bool>) -> Result<(bool, Vec<u8>)> {
    if input.starts_with(PNG) {
        let mut out = PNG.to_vec();
        let mut pos = 8usize;
        let mut found = false;
        let mut ended = false;
        while pos + 12 <= input.len() {
            let len = u32::from_be_bytes(input[pos..pos + 4].try_into()?) as usize;
            let end = pos
                .checked_add(12)
                .and_then(|n| n.checked_add(len))
                .context("invalid PNG chunk")?;
            if end > input.len() {
                bail!("truncated PNG chunk");
            }
            let kind = &input[pos + 4..pos + 8];
            let data = &input[pos + 8..pos + 8 + len];
            let ours = kind == b"tEXt" && data.starts_with(MARK);
            if ours {
                found = &data[MARK.len()..] == b"1";
            }
            if !ours || desired.is_none() {
                out.extend_from_slice(&input[pos..end]);
            }
            if kind == b"IEND" {
                // Insert before IEND, not after it.
                if desired == Some(true) {
                    let insert = out.len() - (end - pos);
                    let mut chunk = Vec::new();
                    let mut data = MARK.to_vec();
                    data.push(b'1');
                    chunk.extend_from_slice(&(data.len() as u32).to_be_bytes());
                    chunk.extend_from_slice(b"tEXt");
                    chunk.extend_from_slice(&data);
                    chunk.extend_from_slice(&crc32(&chunk[4..]).to_be_bytes());
                    out.splice(insert..insert, chunk);
                }
                out.extend_from_slice(&input[end..]);
                ended = true;
                break;
            }
            pos = end;
        }
        if !ended {
            bail!("invalid PNG: missing IEND");
        }
        Ok((found, out))
    } else if input.starts_with(&[0xff, 0xd8]) {
        let mut out = vec![0xff, 0xd8];
        if desired == Some(true) {
            out.extend_from_slice(&[0xff, 0xfe]);
            out.extend_from_slice(&((JPEG_MARK.len() + 2) as u16).to_be_bytes());
            out.extend_from_slice(JPEG_MARK);
        }
        let mut pos = 2;
        let mut found = false;
        loop {
            if pos + 2 > input.len() || input[pos] != 0xff {
                bail!("invalid JPEG marker");
            }
            let start = pos;
            while pos < input.len() && input[pos] == 0xff {
                pos += 1;
            }
            if pos >= input.len() {
                bail!("truncated JPEG marker");
            }
            let marker = input[pos];
            pos += 1;
            if marker == 0xda || marker == 0xd9 {
                out.extend_from_slice(&input[start..]);
                break;
            }
            if marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
                out.extend_from_slice(&input[start..pos]);
                continue;
            }
            if pos + 2 > input.len() {
                bail!("truncated JPEG segment");
            }
            let len = u16::from_be_bytes(input[pos..pos + 2].try_into()?) as usize;
            if len < 2 || pos + len > input.len() {
                bail!("invalid JPEG segment");
            }
            let ours = marker == 0xfe && &input[pos + 2..pos + len] == JPEG_MARK;
            found |= ours;
            if !ours || desired.is_none() {
                out.extend_from_slice(&input[start..pos + len]);
            }
            pos += len;
        }
        Ok((found, out))
    } else {
        bail!("unsupported image format")
    }
}

pub fn read_image(path: &Path) -> Result<bool> {
    use std::io::Read;
    let mut file = fs::File::open(path)?;
    let mut input = Vec::new();
    file.read_to_end(&mut input)?;
    if uses_xattr(&input) {
        return read_xattr(&file);
    }
    Ok(image_marker(&input, None)?.0)
}

pub fn write_image(path: &Path, favorite: bool) -> Result<()> {
    use std::io::Read;
    let mut file = fs::File::open(path)?;
    let before = file.metadata()?;
    let mut input = Vec::new();
    file.read_to_end(&mut input)?;
    if uses_xattr(&input) {
        return write_xattr(&file, favorite);
    }
    let (_, bytes) = image_marker(&input, Some(favorite))?;
    let tmp = path.with_file_name(format!(".vice-meta-{}", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        fs::write(&tmp, bytes)?;
        fs::set_permissions(&tmp, before.permissions())?;
        fs::File::options().write(true).open(&tmp)?.set_times(
            fs::FileTimes::new()
                .set_accessed(before.accessed()?)
                .set_modified(before.modified()?),
        )?;
        let now = fs::metadata(path)?;
        if (
            now.dev(),
            now.ino(),
            now.len(),
            now.mtime(),
            now.mtime_nsec(),
        ) != (
            before.dev(),
            before.ino(),
            before.len(),
            before.mtime(),
            before.mtime_nsec(),
        ) {
            bail!("image changed while saving favorite");
        }
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    let _ = fs::remove_file(&tmp);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn png_and_jpeg_markers_round_trip_without_changing_other_bytes() {
        // The parser preserves every unrelated chunk/segment byte for byte.
        let png = [PNG, b"\0\0\0\x03tEXtfoo\0\0\0\0", b"\0\0\0\0IEND\xaeB`\x82"].concat();
        let jpeg = b"\xff\xd8\xff\xe1\x00\x06Exif\xff\xda\x00\x02\x11\x22\xff\xd9".to_vec();
        for original in [png, jpeg] {
            let (initial, marked) = image_marker(&original, Some(true)).unwrap();
            assert!(!initial);
            assert!(image_marker(&marked, None).unwrap().0);
            let (was_marked, unmarked) = image_marker(&marked, Some(false)).unwrap();
            assert!(was_marked);
            assert_eq!(unmarked, original);
            assert!(!image_marker(&unmarked, None).unwrap().0);
        }
    }
    #[test]
    fn common_formats_favorites_preserve_decoding_and_follow_rename() {
        for (ext, codec) in [
            ("webp", "libwebp"),
            ("gif", "gif"),
            ("bmp", "bmp"),
            ("avif", "libaom-av1"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(format!("image.{ext}"));
            let output = std::process::Command::new("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=red:size=16x16:rate=1",
                    "-frames:v",
                    "1",
                    "-c:v",
                    codec,
                    "-y",
                    path.to_str().unwrap(),
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{ext}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            let original = fs::read(&path).unwrap();
            write_image(&path, true).unwrap();
            assert_eq!(
                fs::read(&path).unwrap(),
                original,
                "{ext}: xattrs must not change image bytes"
            );
            assert!(read_image(&path).unwrap());
            let restarted = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "favorites::tests::read_favorite_in_new_process"])
                .env("VICE_FAVORITE_TEST_PATH", &path)
                .status()
                .unwrap();
            assert!(
                restarted.success(),
                "{ext}: favorite was not readable in a new process"
            );
            let renamed = dir.path().join(format!("renamed.{ext}"));
            fs::rename(&path, &renamed).unwrap();
            assert!(read_image(&renamed).unwrap());
            let decoded = std::process::Command::new("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-i",
                    renamed.to_str().unwrap(),
                    "-f",
                    "null",
                    "-",
                ])
                .output()
                .unwrap();
            assert!(
                decoded.status.success(),
                "{ext}: {}",
                String::from_utf8_lossy(&decoded.stderr)
            );
            write_image(&renamed, false).unwrap();
            assert!(!read_image(&renamed).unwrap());
            assert_eq!(fs::read(&renamed).unwrap(), original);
            fs::remove_file(&renamed).unwrap();
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        }
    }
    #[test]
    fn read_favorite_in_new_process() {
        if let Some(path) = std::env::var_os("VICE_FAVORITE_TEST_PATH") {
            assert!(read_image(Path::new(&path)).unwrap());
        }
    }
    #[test]
    fn avif_compatible_brand_is_recognized() {
        let input = b"\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1avif";
        assert!(uses_xattr(input));
        assert!(!uses_xattr(b"\x00\x00\x00\x10ftypmif1\x00\x00\x00\x00avif"));
    }
    #[test]
    fn rejects_truncated_images_without_writing() {
        assert!(image_marker(b"\x89PNG\r\n\x1a\n\0\0", Some(true)).is_err());
        assert!(image_marker(b"\xff\xd8\xff\xe1\0\x20", Some(true)).is_err());
    }
    #[test]
    fn marker_follows_file_when_copied_to_another_folder() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.png");
        let second = dir.path().join("second.png");
        let png = [PNG, b"\0\0\0\0IEND\xaeB`\x82"].concat();
        fs::write(&first, &png).unwrap();
        write_image(&first, true).unwrap();
        fs::copy(&first, &second).unwrap();
        assert!(read_image(&second).unwrap());
        write_image(&second, false).unwrap();
        assert!(!read_image(&second).unwrap());
        assert!(read_image(&first).unwrap());
    }
}

#[cfg(test)]
mod video_tests {
    use super::*;
    use std::collections::HashMap;

    #[tokio::test]
    async fn video_favorites_round_trip_and_preserve_existing_tags() {
        for (ext, codec) in [
            ("mp4", "mpeg4"),
            ("mov", "mpeg4"),
            ("mkv", "mpeg4"),
            ("webm", "libvpx"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(format!("clip.{ext}"));
            let result = std::process::Command::new("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=size=16x16:rate=1",
                    "-t",
                    "1",
                    "-c:v",
                    codec,
                    "-y",
                    path.to_str().unwrap(),
                ])
                .output()
                .expect("ffmpeg is required");
            assert!(
                result.status.success(),
                "{ext}: {}",
                String::from_utf8_lossy(&result.stderr)
            );
            let tags = HashMap::from([
                ("vice_playlists".to_string(), "existing".to_string()),
                ("vice_favorite".to_string(), "1".to_string()),
            ]);
            assert!(
                crate::media::write_metadata_tags(&path, &tags, 30.0, None)
                    .await
                    .unwrap(),
                "{ext}"
            );
            let copy = dir.path().join(format!("other.{ext}"));
            fs::copy(&path, &copy).unwrap();
            let read = crate::media::probe_container_tags(&copy).await.unwrap();
            assert_eq!(
                read.get("vice_favorite").map(String::as_str),
                Some("1"),
                "{ext}"
            );
            assert_eq!(
                read.get("vice_playlists").map(String::as_str),
                Some("existing"),
                "{ext}"
            );
            let tags = HashMap::from([("vice_favorite".to_string(), "0".to_string())]);
            assert!(
                crate::media::write_metadata_tags(&copy, &tags, 30.0, None)
                    .await
                    .unwrap(),
                "{ext}"
            );
            let read = crate::media::probe_container_tags(&copy).await.unwrap();
            assert_eq!(
                read.get("vice_favorite").map(String::as_str),
                Some("0"),
                "{ext}"
            );
            assert_eq!(
                read.get("vice_playlists").map(String::as_str),
                Some("existing"),
                "{ext}"
            );
        }
    }
}
