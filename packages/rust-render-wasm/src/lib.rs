use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use fancy_regex::RegexBuilder as FancyRegexBuilder;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

const MAX_COMPILED_CACHE_ENTRIES: usize = 256;
const MAX_REGEX_SIZE_LIMIT: usize = 4 * 1024 * 1024;
const FANCY_BACKTRACK_LIMIT: usize = 100_000;

#[derive(Deserialize)]
struct ScriptItem {
    pattern: String,
    replacement: String,
    flags: String,
    kind: String,
    index: usize,
}

#[derive(Serialize)]
struct BatchResult {
    ok: bool,
    status: &'static str,
    data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_index: Option<usize>,
    matched_count: usize,
    fast_hits: usize,
    fancy_hits: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

enum CompiledRegex {
    Fast(regex::Regex),
    Fancy(fancy_regex::Regex),
}

struct RegexCache {
    entries: HashMap<String, (u64, Rc<CompiledRegex>)>,
    tick: u64,
}

impl RegexCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            tick: 0,
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.tick = 0;
    }

    fn get_or_compile(&mut self, pattern: &str, flags: &str) -> Result<Rc<CompiledRegex>, String> {
        // Normalize cache key to only flags that affect regex compilation
        let ci = flags.contains('i');
        let ml = flags.contains('m');
        let dotall = flags.contains('s');
        let key = format!(
            "{}{}{}\0{}",
            if ci { "i" } else { "" },
            if ml { "m" } else { "" },
            if dotall { "s" } else { "" },
            pattern
        );

        self.tick = self.tick.wrapping_add(1);
        if let Some((last_used, compiled)) = self.entries.get_mut(&key) {
            *last_used = self.tick;
            return Ok(Rc::clone(compiled));
        }

        let compiled = compile_hybrid(pattern, ci, ml, dotall)?;
        let rc = Rc::new(compiled);

        if self.entries.len() >= MAX_COMPILED_CACHE_ENTRIES {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }

        self.entries.insert(key, (self.tick, Rc::clone(&rc)));
        Ok(rc)
    }
}

thread_local! {
    static REGEX_CACHE: RefCell<RegexCache> = RefCell::new(RegexCache::new());
}

fn compile_hybrid(
    pattern: &str,
    case_insensitive: bool,
    multi_line: bool,
    dot_all: bool,
) -> Result<CompiledRegex, String> {
    // Fast path: linear-time Rust regex crate (O(n), immune to ReDoS)
    let mut fast_builder = RegexBuilder::new(pattern);
    fast_builder
        .case_insensitive(case_insensitive)
        .multi_line(multi_line)
        .dot_matches_new_line(dot_all)
        .size_limit(MAX_REGEX_SIZE_LIMIT);

    if let Ok(re) = fast_builder.build() {
        return Ok(CompiledRegex::Fast(re));
    }

    // Compat path: fancy-regex for lookaround (?=...), (?<=...), backreferences \1
    let mut prefix = String::new();
    if case_insensitive || multi_line || dot_all {
        prefix.push_str("(?");
        if case_insensitive {
            prefix.push('i');
        }
        if multi_line {
            prefix.push('m');
        }
        if dot_all {
            prefix.push('s');
        }
        prefix.push(')');
    }
    let full_pattern = if prefix.is_empty() {
        pattern.to_string()
    } else {
        format!("{prefix}{pattern}")
    };

    let mut fancy_builder = FancyRegexBuilder::new(&full_pattern);
    fancy_builder
        .backtrack_limit(FANCY_BACKTRACK_LIMIT)
        .delegate_size_limit(MAX_REGEX_SIZE_LIMIT);

    fancy_builder
        .build()
        .map(CompiledRegex::Fancy)
        .map_err(|e| format!("regex compile error: {e}"))
}

fn needs_cbs_evaluation(text: &str) -> bool {
    if text.contains("{{") {
        return true;
    }
    // Check legacy aliases <user>, <char>, <bot> case-insensitively without regex overhead
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        if bytes[i] == b'<' {
            let rem = &bytes[i..];
            if rem.len() >= 5 && rem[..5].eq_ignore_ascii_case(b"<bot>") {
                return true;
            }
            if rem.len() >= 6
                && (rem[..6].eq_ignore_ascii_case(b"<user>")
                    || rem[..6].eq_ignore_ascii_case(b"<char>"))
            {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Expands JS `String.prototype.replace` replacement syntax:
/// `$$`, `$&`, `` $` ``, `$'`, `$n`/`$nn`, `$<name>`.
fn expand_js_replacement<'a>(
    template: &str,
    input: &'a str,
    match_start: usize,
    match_end: usize,
    group_count: usize,
    get_group: &dyn Fn(usize) -> Option<&'a str>,
    get_named: &dyn Fn(&str) -> Option<Option<&'a str>>,
    has_named_groups: bool,
    out: &mut String,
) {
    let bytes = template.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if bytes[i] != b'$' || i + 1 >= len {
            // Copy contiguous non-'$' UTF-8 slice efficiently
            let start = i;
            i += 1;
            while i < len && bytes[i] != b'$' {
                i += 1;
            }
            out.push_str(&template[start..i]);
            continue;
        }

        let next = bytes[i + 1];
        match next {
            b'$' => {
                out.push('$');
                i += 2;
            }
            b'&' => {
                out.push_str(&input[match_start..match_end]);
                i += 2;
            }
            b'`' => {
                out.push_str(&input[..match_start]);
                i += 2;
            }
            b'\'' => {
                out.push_str(&input[match_end..]);
                i += 2;
            }
            b'<' => {
                if has_named_groups {
                    if let Some(close_rel) = template[i + 2..].find('>') {
                        let name = &template[i + 2..i + 2 + close_rel];
                        if let Some(captured) = get_named(name) {
                            if let Some(val) = captured {
                                out.push_str(val);
                            }
                        }
                        i = i + 2 + close_rel + 1;
                        continue;
                    }
                }
                out.push('$');
                i += 1;
            }
            b'0'..=b'9' => {
                // JS checks 2-digit group index first if in range (1..=group_count),
                // then falls back to 1-digit index (1..=group_count).
                let d1 = (next - b'0') as usize;
                if i + 2 < len && bytes[i + 2].is_ascii_digit() {
                    let d2 = (bytes[i + 2] - b'0') as usize;
                    let two_digit = d1 * 10 + d2;
                    if two_digit >= 1 && two_digit <= group_count {
                        if let Some(val) = get_group(two_digit) {
                            out.push_str(val);
                        }
                        i += 3;
                        continue;
                    }
                }
                if d1 >= 1 && d1 <= group_count {
                    if let Some(val) = get_group(d1) {
                        out.push_str(val);
                    }
                    i += 2;
                } else {
                    out.push('$');
                    i += 1;
                }
            }
            _ => {
                out.push('$');
                i += 1;
            }
        }
    }
}

fn replace_fast(
    re: &regex::Regex,
    input: &str,
    replacement: &str,
    global: bool,
) -> (String, bool) {
    let group_count = re.captures_len().saturating_sub(1);
    let has_named = re.capture_names().skip(1).any(|n| n.is_some());
    let mut out = String::with_capacity(input.len());
    let mut last_end = 0;
    let mut matched = false;

    for caps in re.captures_iter(input) {
        let Some(m) = caps.get(0) else {
            continue;
        };
        matched = true;
        out.push_str(&input[last_end..m.start()]);
        expand_js_replacement(
            replacement,
            input,
            m.start(),
            m.end(),
            group_count,
            &|idx| caps.get(idx).map(|g| g.as_str()),
            &|name| {
                if re.capture_names().any(|n| n == Some(name)) {
                    Some(caps.name(name).map(|g| g.as_str()))
                } else {
                    None
                }
            },
            has_named,
            &mut out,
        );
        last_end = m.end();
        if !global {
            break;
        }
    }

    if !matched {
        return (input.to_string(), false);
    }

    out.push_str(&input[last_end..]);
    (out, true)
}

fn replace_fancy(
    re: &fancy_regex::Regex,
    input: &str,
    replacement: &str,
    global: bool,
) -> Result<(String, bool), String> {
    let group_count = re.captures_len().saturating_sub(1);
    let has_named = re.capture_names().skip(1).any(|n| n.is_some());
    let mut out = String::with_capacity(input.len());
    let mut last_end = 0;
    let mut matched = false;

    for caps_res in re.captures_iter(input) {
        let caps = caps_res.map_err(|e| format!("fancy-regex runtime error: {e}"))?;
        let Some(m) = caps.get(0) else {
            continue;
        };
        matched = true;
        out.push_str(&input[last_end..m.start()]);
        expand_js_replacement(
            replacement,
            input,
            m.start(),
            m.end(),
            group_count,
            &|idx| caps.get(idx).map(|g| g.as_str()),
            &|name| {
                if re.capture_names().any(|n| n == Some(name)) {
                    Some(caps.name(name).map(|g| g.as_str()))
                } else {
                    None
                }
            },
            has_named,
            &mut out,
        );
        last_end = m.end();
        if !global {
            break;
        }
    }

    if !matched {
        return Ok((input.to_string(), false));
    }

    out.push_str(&input[last_end..]);
    Ok((out, true))
}

/// Applies `@@move_top` or `@@move_bottom` identically to `scripts.ts`.
fn apply_move_action(
    compiled: &CompiledRegex,
    input: &str,
    replacement: &str,
    global: bool,
    move_top: bool,
) -> Result<(String, bool), String> {
    let cleaned_template = replacement
        .replace("@@move_top ", "")
        .replace("@@move_bottom ", "");

    let mut moved_chunks: Vec<String> = Vec::new();
    let mut stripped = String::with_capacity(input.len());
    let mut last_end = 0;
    let mut matched = false;

    match compiled {
        CompiledRegex::Fast(re) => {
            let group_count = re.captures_len().saturating_sub(1);
            let has_named = re.capture_names().skip(1).any(|n| n.is_some());
            for caps in re.captures_iter(input) {
                let Some(m) = caps.get(0) else {
                    continue;
                };
                matched = true;
                stripped.push_str(&input[last_end..m.start()]);
                last_end = m.end();

                let mut chunk = String::new();
                expand_move_template(
                    &cleaned_template,
                    m.as_str(),
                    group_count,
                    &|idx| caps.get(idx).map(|g| g.as_str()),
                    &|name| {
                        if has_named {
                            caps.name(name).map(|g| g.as_str())
                        } else {
                            None
                        }
                    },
                    &mut chunk,
                );
                moved_chunks.push(chunk);

                if !global {
                    break;
                }
            }
        }
        CompiledRegex::Fancy(re) => {
            let group_count = re.captures_len().saturating_sub(1);
            let has_named = re.capture_names().skip(1).any(|n| n.is_some());
            for caps_res in re.captures_iter(input) {
                let caps = caps_res.map_err(|e| format!("fancy-regex runtime error: {e}"))?;
                let Some(m) = caps.get(0) else {
                    continue;
                };
                matched = true;
                stripped.push_str(&input[last_end..m.start()]);
                last_end = m.end();

                let mut chunk = String::new();
                expand_move_template(
                    &cleaned_template,
                    m.as_str(),
                    group_count,
                    &|idx| caps.get(idx).map(|g| g.as_str()),
                    &|name| {
                        if has_named {
                            caps.name(name).map(|g| g.as_str())
                        } else {
                            None
                        }
                    },
                    &mut chunk,
                );
                moved_chunks.push(chunk);

                if !global {
                    break;
                }
            }
        }
    }

    if !matched {
        return Ok((input.to_string(), false));
    }

    stripped.push_str(&input[last_end..]);
    let mut result = stripped;
    for chunk in moved_chunks {
        if move_top {
            result = format!("{chunk}\n{result}");
        } else {
            result = format!("{result}\n{chunk}");
        }
    }
    Ok((result, true))
}

/// Expands `@@move_top` / `@@move_bottom` placeholders matching `scripts.ts`:
/// `(?<!\$)\$[0-9]+`, `\$&`, `(?<!\$)\$<([^>]+)>`.
fn expand_move_template<'a>(
    template: &str,
    full_match: &'a str,
    group_count: usize,
    get_group: &dyn Fn(usize) -> Option<&'a str>,
    get_named: &dyn Fn(&str) -> Option<&'a str>,
    out: &mut String,
) {
    let bytes = template.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        if bytes[i] != b'$' || i + 1 >= len {
            out.push(template[i..].chars().next().unwrap());
            i += template[i..].chars().next().unwrap().len_utf8();
            continue;
        }

        let preceded_by_dollar = i > 0 && bytes[i - 1] == b'$';
        let next = bytes[i + 1];

        if next == b'&' {
            out.push_str(full_match);
            i += 2;
            continue;
        }

        if !preceded_by_dollar && next.is_ascii_digit() {
            let mut end = i + 1;
            while end < len && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if let Ok(idx) = template[i + 1..end].parse::<usize>() {
                if idx <= group_count {
                    if idx == 0 {
                        out.push_str(full_match);
                    } else if let Some(val) = get_group(idx) {
                        out.push_str(val);
                    }
                    i = end;
                    continue;
                }
            }
            out.push_str(&template[i..end]);
            i = end;
            continue;
        }

        if !preceded_by_dollar && next == b'<' {
            if let Some(close_rel) = template[i + 2..].find('>') {
                let name = &template[i + 2..i + 2 + close_rel];
                if let Some(val) = get_named(name) {
                    out.push_str(val);
                    i = i + 2 + close_rel + 1;
                    continue;
                }
            }
        }

        out.push('$');
        i += 1;
    }
}

fn run_regex_batch_impl(input: &str, scripts_json: &str) -> BatchResult {
    let scripts: Vec<ScriptItem> = match serde_json::from_str(scripts_json) {
        Ok(v) => v,
        Err(e) => {
            return BatchResult {
                ok: false,
                status: "error",
                data: input.to_string(),
                next_index: None,
                matched_count: 0,
                fast_hits: 0,
                fancy_hits: 0,
                error: Some(format!("scripts parse error: {e}")),
            };
        }
    };

    let mut data = input.to_string();
    let mut matched_count = 0usize;
    let mut fast_hits = 0usize;
    let mut fancy_hits = 0usize;

    for item in &scripts {
        let compiled = REGEX_CACHE.with(|cache| {
            cache
                .borrow_mut()
                .get_or_compile(&item.pattern, &item.flags)
        });

        let compiled = match compiled {
            Ok(re) => re,
            Err(err) => {
                return BatchResult {
                    ok: true,
                    status: "fallback",
                    data,
                    next_index: Some(item.index),
                    matched_count,
                    fast_hits,
                    fancy_hits,
                    error: Some(err),
                };
            }
        };

        let global = item.flags.contains('g');
        match compiled.as_ref() {
            CompiledRegex::Fast(_) => fast_hits += 1,
            CompiledRegex::Fancy(_) => fancy_hits += 1,
        }

        let step_result = match item.kind.as_str() {
            "move_top" => apply_move_action(&compiled, &data, &item.replacement, global, true),
            "move_bottom" => apply_move_action(&compiled, &data, &item.replacement, global, false),
            _ => match compiled.as_ref() {
                CompiledRegex::Fast(re) => Ok(replace_fast(re, &data, &item.replacement, global)),
                CompiledRegex::Fancy(re) => replace_fancy(re, &data, &item.replacement, global),
            },
        };

        match step_result {
            Ok((next_data, did_match)) => {
                if did_match {
                    matched_count += 1;
                    data = next_data;
                    // For normal replace actions, if replacement introduced CBS tokens,
                    // pause so the host can evaluate risuChatParser before continuing.
                    if item.kind == "replace" && needs_cbs_evaluation(&data) {
                        return BatchResult {
                            ok: true,
                            status: "needs_cbs",
                            data,
                            next_index: Some(item.index + 1),
                            matched_count,
                            fast_hits,
                            fancy_hits,
                            error: None,
                        };
                    }
                }
            }
            Err(err) => {
                return BatchResult {
                    ok: true,
                    status: "fallback",
                    data,
                    next_index: Some(item.index),
                    matched_count,
                    fast_hits,
                    fancy_hits,
                    error: Some(err),
                };
            }
        }
    }

    BatchResult {
        ok: true,
        status: "done",
        data,
        next_index: None,
        matched_count,
        fast_hits,
        fancy_hits,
        error: None,
    }
}

#[wasm_bindgen]
pub fn run_regex_batch(input: &str, scripts_json: &str) -> String {
    let result = run_regex_batch_impl(input, scripts_json);
    serde_json::to_string(&result)
        .unwrap_or_else(|_| "{\"ok\":false,\"status\":\"error\",\"data\":\"\",\"matched_count\":0,\"fast_hits\":0,\"fancy_hits\":0,\"error\":\"serialize error\"}".to_string())
}

#[wasm_bindgen]
pub fn clear_regex_cache() {
    REGEX_CACHE.with(|cache| cache.borrow_mut().clear());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_replace_and_js_backrefs() {
        let scripts = serde_json::json!([
            {
                "pattern": "(\\w+)\\s+(\\w+)",
                "replacement": "$2-$1 ($$&=$&)",
                "flags": "g",
                "kind": "replace",
                "index": 0
            }
        ])
        .to_string();

        let res = run_regex_batch_impl("hello world", &scripts);
        assert!(res.ok);
        assert_eq!(res.status, "done");
        assert_eq!(res.data, "world-hello ($&=hello world)");
        assert_eq!(res.fast_hits, 1);
        assert_eq!(res.fancy_hits, 0);
    }

    #[test]
    fn fancy_regex_lookbehind_and_lookahead() {
        let scripts = serde_json::json!([
            {
                "pattern": "(?<=\\[HP: )(\\d+)(?=\\])",
                "replacement": "<b>$1</b>",
                "flags": "g",
                "kind": "replace",
                "index": 0
            }
        ])
        .to_string();

        let res = run_regex_batch_impl("Status [HP: 100]", &scripts);
        assert!(res.ok);
        assert_eq!(res.status, "done");
        assert_eq!(res.data, "Status [HP: <b>100</b>]");
        assert_eq!(res.fast_hits, 0);
        assert_eq!(res.fancy_hits, 1);
    }

    #[test]
    fn pauses_for_cbs_only_when_matched_and_cbs_present() {
        let scripts = serde_json::json!([
            {
                "pattern": "NO_MATCH",
                "replacement": "{{user}}",
                "flags": "g",
                "kind": "replace",
                "index": 0
            },
            {
                "pattern": "HERO",
                "replacement": "{{user}}",
                "flags": "g",
                "kind": "replace",
                "index": 1
            },
            {
                "pattern": "AFTER",
                "replacement": "DONE",
                "flags": "g",
                "kind": "replace",
                "index": 2
            }
        ])
        .to_string();

        let res = run_regex_batch_impl("Hi HERO AFTER", &scripts);
        assert_eq!(res.status, "needs_cbs");
        assert_eq!(res.data, "Hi {{user}} AFTER");
        assert_eq!(res.next_index, Some(2));
    }

    #[test]
    fn move_top_and_move_bottom_actions() {
        let scripts = serde_json::json!([
            {
                "pattern": "<status>(.*?)</status>",
                "replacement": "@@move_top <div class=\"st\">$1</div>",
                "flags": "s",
                "kind": "move_top",
                "index": 0
            }
        ])
        .to_string();

        let res = run_regex_batch_impl("Hello <status>HP 10</status> world", &scripts);
        assert_eq!(res.status, "done");
        assert_eq!(res.data, "<div class=\"st\">HP 10</div>\nHello  world");
    }

    #[test]
    fn invalid_pattern_triggers_graceful_fallback() {
        let scripts = serde_json::json!([
            {
                "pattern": "foo",
                "replacement": "bar",
                "flags": "g",
                "kind": "replace",
                "index": 0
            },
            {
                "pattern": "(unclosed",
                "replacement": "x",
                "flags": "g",
                "kind": "replace",
                "index": 1
            }
        ])
        .to_string();

        let res = run_regex_batch_impl("foo baz", &scripts);
        assert!(res.ok);
        assert_eq!(res.status, "fallback");
        assert_eq!(res.data, "bar baz");
        assert_eq!(res.next_index, Some(1));
    }
}
