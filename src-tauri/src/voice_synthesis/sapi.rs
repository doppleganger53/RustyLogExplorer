use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows::{
    core::{IUnknown, BSTR},
    Win32::{
        Foundation::VARIANT_FALSE,
        Media::Speech::{
            ISpeechFileStream, ISpeechVoice, SAFT22kHz16BitMono, SSFMCreateForWrite, SVSFDefault,
            SpFileStream, SpVoice,
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED,
        },
    },
};

struct Apartment;

impl Apartment {
    fn enter() -> windows::core::Result<Self> {
        // COM initialization is balanced even when this thread was already an STA.
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

pub(super) struct SpeechEngine {
    voice: ISpeechVoice,
    // The voice is released before its apartment, in field declaration order.
    _apartment: Apartment,
    pub(super) voice_token: String,
    pub(super) rate: i32,
    pub(super) volume: i32,
}

impl SpeechEngine {
    pub(super) fn new() -> windows::core::Result<Self> {
        let apartment = Apartment::enter()?;
        // The voice and token are used only in the initialized apartment on this thread.
        unsafe {
            let voice: ISpeechVoice =
                CoCreateInstance(&SpVoice, None::<&IUnknown>, CLSCTX_INPROC_SERVER)?;
            let token = voice.Voice()?;
            let voice_token = token.Id()?.to_string();
            voice.putref_Voice(&token)?;
            // pyttsx3 2.99 maps its default 200 WPM to +2 for installed SAPI
            // voices, except Microsoft Sam, which uses a different calibration.
            let rate = if voice_token
                == r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech\Voices\Tokens\MSSam"
            {
                3
            } else {
                2
            };
            voice.SetRate(rate)?;
            voice.SetVolume(100)?;
            let rate = voice.Rate()?;
            let volume = voice.Volume()?;
            Ok(Self {
                voice,
                _apartment: apartment,
                voice_token,
                rate,
                volume,
            })
        }
    }

    pub(super) fn render(&self, text: &str, path: &Path) -> windows::core::Result<()> {
        let filename = BSTR::from_wide(&path.as_os_str().encode_wide().collect::<Vec<_>>());
        let text = BSTR::from(text);
        // Binding the file before Speak supports sessions without a playback device.
        // SVSFDefault is synchronous, so Close can finalize the WAV immediately.
        unsafe {
            let stream: ISpeechFileStream =
                CoCreateInstance(&SpFileStream, None::<&IUnknown>, CLSCTX_INPROC_SERVER)?;
            stream.Format()?.SetType(SAFT22kHz16BitMono)?;
            stream.Open(&filename, SSFMCreateForWrite, VARIANT_FALSE)?;
            self.voice.putref_AudioOutputStream(&stream)?;
            let spoken = self.voice.Speak(&text, SVSFDefault);
            let closed = stream.Close();
            spoken?;
            closed
        }
    }
}
