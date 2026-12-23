//! Reply anchors only. Consume invalid local destinations rather than falling through to open.
use rune::{PointerButton, Tx};

pub(super) fn activate(href: &str, dir: &str, tx: &mut Tx) -> bool {
    let url = href.trim();
    let raw = url.split(['?', '#']).next().unwrap_or_default();
    if raw.is_empty() || opencode_kit::machine_path::is_machine_path(raw) && !file_scheme(raw) {
        return false;
    }
    let source = if file_scheme(raw) {
        let rest = &raw[5..];
        if let Some(authority) = rest.strip_prefix("//") {
            let Some((host, _)) = authority.split_once('/') else { return true };
            if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") { return true; }
            &authority[host.len()..]
        } else if rest.starts_with('/') {
            rest
        } else {
            return true;
        }
    } else {
        if let Some((scheme, tail)) = raw.split_once(':')
            && scheme.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b))
            && !(scheme.len() == 1 && !tail.starts_with("//")
                && (tail.starts_with(['/', '\\']) || matches!(tail.get(..3), Some("%2F" | "%2f" | "%5C" | "%5c"))))
        {
            return false;
        }
        raw
    };
    if href.chars().any(char::is_control) || source.split('%').skip(1).any(|s| {
        !s.as_bytes().get(..2).is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    }) { return true; }
    let Some(decoded) = crate::media::parse::percent_decode_path(source) else { return true };
    if double_root(&decoded) { return true; }
    let path = if file_scheme(raw) && drive(&decoded[1..]) { &decoded[1..] } else { &decoded };
    let hash_line = url.rsplit_once('#').and_then(|(_, hash)| line_range(hash.strip_prefix(['L', 'l'])?, true));
    let colon_line = source.match_indices(':').find_map(|(i, _)| {
        let suffix = &source[i + 1..];
        line_range(suffix.strip_suffix(':').unwrap_or(suffix), false)
    });
    if hash_line == Some(true) || colon_line == Some(true) || opencode_kit::machine_path::is_machine_path(path)
    {
        return false;
    }
    if tx.button() != PointerButton::Primary || !crate::plain_click(tx) || tx.key_repeat()
        || tx.text_selection().is_some() || tx.virtual_document_selection().is_some()
    {
        return true;
    }
    let mut full = if path.starts_with('/') || drive(path) {
        path.to_owned()
    } else if (dir.starts_with('/') || drive(dir)) && !double_root(dir) && !dir.chars().any(char::is_control) {
        format!("{}/{path}", dir.trim_end_matches('/'))
    } else {
        return true;
    };
    let root = if full.starts_with('/') { 1 } else {
        full = full.replace('\\', "/");
        3
    };
    let mut parts = Vec::new();
    for part in full[root..].split('/') {
        match part {
            "" | "." => {}
            ".." => { parts.pop(); }
            _ => parts.push(part),
        }
    }
    tx.copy(format!("{}{}", &full[..root], parts.join("/")));
    true
}

fn file_scheme(path: &str) -> bool {
    path.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"))
}

fn drive(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

fn double_root(path: &str) -> bool {
    matches!(path.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

// Match features/files/code_paths/syntax.rs before decoding escaped delimiters.
// Some(false) consumes an out-of-range match before its column can become a line.
fn line_range(range: &str, hash: bool) -> Option<bool> {
    let column = if hash { ['C', 'c'] } else { [':', ':'] };
    let point = |s: &str| {
        let line = match s.split_once(column) {
            Some((line, col)) if digits(col) => line,
            Some(_) => return None,
            None => s,
        };
        digits(line).then(|| matches!(line.parse::<u32>(), Ok(1..=1_000_000)))
    };
    match range.split_once('-') {
        Some((start, end)) => {
            let end = if hash { end.strip_prefix(['L', 'l']).unwrap_or(end) } else { end };
            let (a, b) = (point(start)?, point(end)?);
            Some(a && b)
        }
        None => point(range),
    }
}
