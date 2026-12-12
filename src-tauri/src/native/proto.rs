//! The few protobuf messages the native engine speaks, encoded and read by hand.
//!
//! The engine must outlive librespot, so it can't lean on librespot-protocol's
//! generated types. Every message here is small and fixed (the access-point
//! handshake, login5, extended metadata, storage-resolve), so a field writer
//! and the crate's own wire reader (`internal::wire`) cover all of it.

pub use crate::internal::wire::Value;

/// A message being built, field by field, in the order written.
#[derive(Default, Clone)]
pub struct Msg(Vec<u8>);

impl Msg {
    pub fn new() -> Self {
        Self(Vec::new())
    }

    fn tag(&mut self, field: u32, wire: u8) {
        crate::internal::wire::put_varint(&mut self.0, ((field as u64) << 3) | wire as u64);
    }

    pub fn varint(mut self, field: u32, value: u64) -> Self {
        self.tag(field, 0);
        crate::internal::wire::put_varint(&mut self.0, value);
        self
    }

    /// A `double` (wire type 1, little-endian).
    pub fn double(mut self, field: u32, value: f64) -> Self {
        self.tag(field, 1);
        self.0.extend_from_slice(&value.to_le_bytes());
        self
    }

    pub fn bytes(mut self, field: u32, data: &[u8]) -> Self {
        crate::internal::wire::put_bytes(&mut self.0, field, data);
        self
    }

    pub fn string(self, field: u32, text: &str) -> Self {
        self.bytes(field, text.as_bytes())
    }

    pub fn msg(self, field: u32, inner: Msg) -> Self {
        self.bytes(field, &inner.0)
    }

    pub fn into_vec(self) -> Vec<u8> {
        self.0
    }
}

/// A decoded message: its top-level fields, readable by number.
pub struct Fields<'a>(Vec<(u32, Value<'a>)>);

impl<'a> Fields<'a> {
    pub fn parse(data: &'a [u8]) -> Option<Self> {
        crate::internal::wire::fields(data).map(Self)
    }

    /// The last length-delimited value of `field` (protobuf's "last one wins").
    pub fn bytes(&self, field: u32) -> Option<&'a [u8]> {
        self.0.iter().rev().find_map(|(n, v)| match v {
            Value::Bytes(b) if *n == field => Some(*b),
            _ => None,
        })
    }

    /// Every length-delimited value of a repeated `field`, in order.
    pub fn all_bytes(&self, field: u32) -> Vec<&'a [u8]> {
        self.0
            .iter()
            .filter_map(|(n, v)| match v {
                Value::Bytes(b) if *n == field => Some(*b),
                _ => None,
            })
            .collect()
    }

    pub fn string(&self, field: u32) -> Option<&'a str> {
        self.bytes(field).and_then(|b| std::str::from_utf8(b).ok())
    }

    pub fn varint(&self, field: u32) -> Option<u64> {
        self.0.iter().rev().find_map(|(n, v)| match v {
            Value::Varint(x) if *n == field => Some(*x),
            _ => None,
        })
    }

    /// A `sint32` field (zigzag encoded).
    pub fn sint32(&self, field: u32) -> Option<i32> {
        self.varint(field).map(|v| ((v >> 1) as i64 ^ -((v & 1) as i64)) as i32)
    }

    /// A nested message.
    pub fn msg(&self, field: u32) -> Option<Fields<'a>> {
        self.bytes(field).and_then(Fields::parse)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_nested_messages() {
        let data = Msg::new()
            .string(1, "spotify:track:x")
            .msg(2, Msg::new().varint(1, 10).bytes(2, &[1, 2, 3]))
            .msg(2, Msg::new().varint(1, 11))
            .varint(7, 3) // sint32 -2
            .into_vec();
        let f = Fields::parse(&data).unwrap();
        assert_eq!(f.string(1), Some("spotify:track:x"));
        let inner = f.all_bytes(2);
        assert_eq!(inner.len(), 2);
        assert_eq!(Fields::parse(inner[1]).unwrap().varint(1), Some(11));
        assert_eq!(f.msg(2).unwrap().varint(1), Some(11));
        assert_eq!(f.sint32(7), Some(-2));
    }
}
