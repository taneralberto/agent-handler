//! Shared model selector grammar. Used by the OpenCode catalog reader and by
//! fallback-model validation so both accept exactly the same selector forms.

/// True when `value` is a usable model selector: a non-empty provider id, a
/// non-empty model id, and — when present — a non-empty variant id without a
/// second `#`. Additional `/` characters are allowed in the model id.
pub(crate) fn is_model_selector(value: &str) -> bool {
    if value.is_empty() || value.chars().any(char::is_whitespace) {
        return false;
    }
    let (base, variant) = match value.split_once('#') {
        Some((base, variant)) => (base, Some(variant)),
        None => (value, None),
    };
    let mut parts = base.splitn(2, '/');
    let provider = parts.next().unwrap_or_default();
    let model = parts.next().unwrap_or_default();
    if provider.is_empty() || model.is_empty() {
        return false;
    }
    match variant {
        Some(variant) => !variant.is_empty() && !variant.contains('#'),
        None => true,
    }
}
