// SPDX-License-Identifier: MPL-2.0

use gst::{glib, prelude::*};

mod codec;
mod imp;
mod wire;

glib::wrapper! {
    pub struct RtpRsFec(ObjectSubclass<imp::RtpRsFec>) @extends gst::Element, gst::Object;
}

pub(crate) fn register(plugin: &gst::Plugin) -> Result<(), glib::BoolError> {
    gst::Element::register(Some(plugin), "rtpbabaganrsfec", gst::Rank::NONE, RtpRsFec::static_type())
}
