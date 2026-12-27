use serde_json::{Map, Number, Value};

pub fn yaml_to_json(value: &serde_yaml::Value) -> Value {
    match value {
        serde_yaml::Value::Null => Value::Null,
        serde_yaml::Value::Bool(v) => Value::Bool(*v),
        serde_yaml::Value::Number(number) => {
            if let Some(v) = number.as_i64() {
                Value::Number(Number::from(v))
            } else if let Some(v) = number.as_u64() {
                Value::Number(Number::from(v))
            } else if let Some(v) = number.as_f64() {
                Number::from_f64(v).map_or(Value::Null, Value::Number)
            } else {
                Value::Null
            }
        }
        serde_yaml::Value::String(v) => Value::String(v.clone()),
        serde_yaml::Value::Sequence(items) => {
            Value::Array(items.iter().map(yaml_to_json).collect())
        }
        serde_yaml::Value::Mapping(entries) => {
            let mut output = Map::new();
            for (key, item) in entries {
                let key_text = match key {
                    serde_yaml::Value::String(text) => text.clone(),
                    serde_yaml::Value::Number(number) => number.to_string(),
                    serde_yaml::Value::Bool(flag) => flag.to_string(),
                    serde_yaml::Value::Null => "null".to_string(),
                    other => yaml_to_json(other).to_string(),
                };
                output.insert(key_text, yaml_to_json(item));
            }
            Value::Object(output)
        }
        serde_yaml::Value::Tagged(tagged) => yaml_to_json(&tagged.value),
    }
}

pub fn parse_yaml_to_json(yaml: &str) -> Result<Value, serde_yaml::Error> {
    let parsed = serde_yaml::from_str::<serde_yaml::Value>(yaml)?;
    Ok(yaml_to_json(&parsed))
}

pub fn stabilize_json(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(stabilize_json).collect()),
        Value::Object(input) => {
            let mut keys = input.keys().cloned().collect::<Vec<_>>();
            keys.sort();
            let mut output = Map::new();
            for key in keys {
                if let Some(item) = input.get(&key) {
                    output.insert(key, stabilize_json(item));
                }
            }
            Value::Object(output)
        }
        scalar => scalar.clone(),
    }
}

fn looks_numeric(text: &str) -> bool {
    let mut chars = text.chars().peekable();
    if matches!(chars.peek(), Some('+') | Some('-')) {
        chars.next();
    }
    let mut digits = 0_usize;
    let mut dots = 0_usize;
    let mut exponent = false;
    for ch in chars {
        if ch.is_ascii_digit() {
            digits += 1;
        } else if ch == '.' && !exponent {
            dots += 1;
        } else if matches!(ch, 'e' | 'E') && digits > 0 && !exponent {
            exponent = true;
        } else if matches!(ch, '+' | '-') && exponent {
            continue;
        } else {
            return false;
        }
    }
    digits > 0 && dots <= 1
}

fn yaml_plain_safe(text: &str) -> bool {
    if text.is_empty() || text != text.trim() {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "null" | "~" | "true" | "false" | "yes" | "no" | "on" | "off" | "y" | "n"
    ) || looks_numeric(&lower)
    {
        return false;
    }
    if text.chars().any(|ch| ch.is_control()) {
        return false;
    }
    let first = text.chars().next().unwrap_or(' ');
    if matches!(
        first,
        '?' | ':'
            | ','
            | '['
            | ']'
            | '{'
            | '}'
            | '#'
            | '&'
            | '*'
            | '!'
            | '|'
            | '>'
            | '\''
            | '"'
            | '%'
            | '@'
            | '`'
    ) || (first == '-' && text.chars().nth(1).is_none_or(|ch| ch.is_whitespace()))
    {
        return false;
    }
    !text.contains(": ") && !text.contains(" #")
}

fn quote_double(text: &str) -> String {
    let mut output = String::with_capacity(text.len() + 2);
    output.push('"');
    for ch in text.chars() {
        match ch {
            '\\' => output.push_str("\\\\"),
            '"' => output.push_str("\\\""),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            ch if ch.is_control() => output.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => output.push(ch),
        }
    }
    output.push('"');
    output
}

fn scalar_yaml(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(v) => v.to_string(),
        Value::Number(v) => v.to_string(),
        Value::String(text) => {
            if yaml_plain_safe(text) {
                text.clone()
            } else {
                quote_double(text)
            }
        }
        Value::Array(_) | Value::Object(_) => unreachable!("container is not a scalar"),
    }
}

fn key_yaml(key: &str) -> String {
    if yaml_plain_safe(key) {
        key.to_string()
    } else {
        quote_double(key)
    }
}

fn indent(output: &mut String, count: usize) {
    output.push_str(&" ".repeat(count));
}

fn write_map_entries(map: &Map<String, Value>, level: usize, output: &mut String) {
    for (key, value) in map {
        indent(output, level);
        output.push_str(&key_yaml(key));
        match value {
            Value::Object(object) if object.is_empty() => output.push_str(": {}\n"),
            Value::Array(items) if items.is_empty() => output.push_str(": []\n"),
            Value::Object(object) => {
                output.push_str(":\n");
                write_map_entries(object, level + 2, output);
            }
            Value::Array(items) => {
                output.push_str(":\n");
                write_sequence(items, level + 2, output);
            }
            scalar => {
                output.push_str(": ");
                output.push_str(&scalar_yaml(scalar));
                output.push('\n');
            }
        }
    }
}

fn write_inline_map_entry(
    key: &str,
    value: &Value,
    prefix: &str,
    continuation_level: usize,
    output: &mut String,
) {
    output.push_str(prefix);
    output.push_str(&key_yaml(key));
    match value {
        Value::Object(object) if object.is_empty() => output.push_str(": {}\n"),
        Value::Array(items) if items.is_empty() => output.push_str(": []\n"),
        Value::Object(object) => {
            output.push_str(":\n");
            write_map_entries(object, continuation_level + 2, output);
        }
        Value::Array(items) => {
            output.push_str(":\n");
            write_sequence(items, continuation_level + 2, output);
        }
        scalar => {
            output.push_str(": ");
            output.push_str(&scalar_yaml(scalar));
            output.push('\n');
        }
    }
}

fn write_sequence(items: &[Value], level: usize, output: &mut String) {
    for item in items {
        match item {
            Value::Object(object) if object.is_empty() => {
                indent(output, level);
                output.push_str("- {}\n");
            }
            Value::Object(object) => {
                let mut entries = object.iter();
                if let Some((first_key, first_value)) = entries.next() {
                    indent(output, level);
                    let prefix = "- ".to_string();
                    write_inline_map_entry(first_key, first_value, &prefix, level + 2, output);
                    for (key, value) in entries {
                        write_inline_map_entry(
                            key,
                            value,
                            &" ".repeat(level + 2),
                            level + 2,
                            output,
                        );
                    }
                }
            }
            Value::Array(nested) if nested.is_empty() => {
                indent(output, level);
                output.push_str("- []\n");
            }
            Value::Array(nested) => {
                indent(output, level);
                output.push_str("-\n");
                write_sequence(nested, level + 2, output);
            }
            scalar => {
                indent(output, level);
                output.push_str("- ");
                output.push_str(&scalar_yaml(scalar));
                output.push('\n');
            }
        }
    }
}

pub fn emit_yaml(value: &Value) -> String {
    let mut output = String::new();
    match value {
        Value::Object(map) => write_map_entries(map, 0, &mut output),
        Value::Array(items) => write_sequence(items, 0, &mut output),
        scalar => {
            output.push_str(&scalar_yaml(scalar));
            output.push('\n');
        }
    }
    output
}

pub fn canonical_json_text(value: &Value) -> String {
    serde_json::to_string_pretty(&stabilize_json(value)).unwrap_or_else(|_| "null".to_string())
}

pub fn canonical_yaml_semantics(yaml: &str) -> Result<String, serde_yaml::Error> {
    parse_yaml_to_json(yaml).map(|value| canonical_json_text(&value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn emitter_uses_yaml_package_style_nested_sequences() {
        let yaml = emit_yaml(&json!({
            "dns": {"enable": true, "nameserver": ["https://dns.google/dns-query", "system"]},
            "proxies": [{"cipher":"aes-128-gcm","name":"Direct Main","port":1443}]
        }));
        assert!(yaml.contains("nameserver:\n    - https://dns.google/dns-query"));
        assert!(yaml.contains("proxies:\n  - cipher: aes-128-gcm"));
    }
}
