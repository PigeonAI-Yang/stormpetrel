use crate::daemon::yamlutil::{emit_yaml, parse_yaml_to_json};
use serde_json::{Map, Value};
use std::collections::BTreeSet;

const REDACTED_VALUE: &str = "<redacted>";

fn sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("uuid")
        || lower.contains("psk")
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("private-key")
        || lower.contains("private_key")
        || lower.contains("privatekey")
        || lower.contains("api-key")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("authorization")
        || lower.contains("auth-password")
}

fn redact_value(value: &Value, key_name: Option<&str>) -> Value {
    if key_name.is_some_and(sensitive_key) {
        return Value::String(REDACTED_VALUE.to_string());
    }
    match value {
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| redact_value(item, None)).collect())
        }
        Value::Object(object) => {
            let mut output = Map::new();
            for (key, item) in object {
                output.insert(key.clone(), redact_value(item, Some(key)));
            }
            Value::Object(output)
        }
        scalar => scalar.clone(),
    }
}

fn collect_values(value: &Value, output: &mut BTreeSet<String>, key_name: Option<&str>) {
    if key_name.is_some_and(sensitive_key) {
        let text = match value {
            Value::String(text) if text.len() >= 4 => Some(text.clone()),
            Value::Number(number) => {
                let text = number.to_string();
                (text.len() >= 4).then_some(text)
            }
            Value::Bool(flag) => {
                let text = flag.to_string();
                (text.len() >= 4).then_some(text)
            }
            _ => None,
        };
        if let Some(text) = text {
            output.insert(text);
        }
        return;
    }
    match value {
        Value::Array(items) => {
            for item in items {
                collect_values(item, output, None);
            }
        }
        Value::Object(object) => {
            for (key, item) in object {
                collect_values(item, output, Some(key));
            }
        }
        _ => {}
    }
}

pub fn sensitive_values_from_yaml(yaml_text: &str) -> Vec<String> {
    let Ok(parsed) = parse_yaml_to_json(yaml_text) else {
        return Vec::new();
    };
    let mut output = BTreeSet::new();
    collect_values(&parsed, &mut output, None);
    let mut values = output.into_iter().collect::<Vec<_>>();
    values.sort_by_key(|value| std::cmp::Reverse(value.len()));
    values
}

pub fn redact_sensitive_text(text: &str, sensitive_values: &[String]) -> String {
    let mut output = text.to_string();
    for value in sensitive_values {
        output = output.replace(value, REDACTED_VALUE);
    }
    output
}

fn fallback_redact_lines(yaml_text: &str) -> String {
    yaml_text
        .lines()
        .map(|line| {
            let Some(colon) = line.find(':') else {
                return line.to_string();
            };
            let key = line[..colon].trim_start_matches('-').trim();
            if sensitive_key(key) {
                format!("{}: {REDACTED_VALUE}", &line[..colon])
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn redact_yaml_secrets(yaml_text: &str) -> String {
    match parse_yaml_to_json(yaml_text) {
        Ok(parsed) => emit_yaml(&redact_value(&parsed, None)),
        Err(_) => fallback_redact_lines(yaml_text),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_sensitive_keys_recursively() {
        let redacted = redact_yaml_secrets(
            "proxies:\n  - password: secret-value\n    uuid: abcdef\n    name: node\n",
        );
        assert!(redacted.contains("password: <redacted>"));
        assert!(redacted.contains("uuid: <redacted>"));
        assert!(!redacted.contains("secret-value"));
    }
}
