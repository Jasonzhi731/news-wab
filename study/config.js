// Default settings for this deployment. The API URL is not a secret: writes need the token (reads too, once
// READ_TOKEN_REQUIRED is on), which each device enters on the entry screen and never ships here.
window.NV_CONFIG = {
  apiUrl: 'https://script.google.com/macros/s/AKfycbxalrfuFwsbJEhjpo27_edPrggbT-7JY2vlO8P4T49Dl57JelsW0Q6X0E-5RhtXBGjD/exec',
  version: '3.10.1',
  // User's choice (2026-11-30): NVIDIA Nemotron 3.5 VL for both example sentences and the chat (~5–8 s per answer)
  aiModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  chatModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
};
