use crate::{ProfileError, Result};
use quick_xml::events::{attributes::Attribute, BytesStart};
use std::borrow::Cow;

// Profile readers use a handful of attributes from each recognized tag.
pub(crate) const MAX_ATTRIBUTES_PER_TAG: usize = 64;

pub(crate) fn attributes<'a>(
    tag: &'a BytesStart<'_>,
) -> impl Iterator<Item = Result<Attribute<'a>>> {
    tag.attributes().enumerate().map(|(index, attribute)| {
        if index >= MAX_ATTRIBUTES_PER_TAG {
            return Err(ProfileError::ResourceLimit);
        }
        attribute.map_err(|_| ProfileError::InvalidMetadata)
    })
}

pub(crate) fn unescape<'a>(attribute: &'a Attribute<'_>) -> Result<Cow<'a, str>> {
    let raw = std::str::from_utf8(&attribute.value).map_err(|_| ProfileError::InvalidMetadata)?;
    quick_xml::escape::unescape(raw).map_err(|_| ProfileError::InvalidMetadata)
}
