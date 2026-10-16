// The device's sampleRate is authoritative. A windowed-sinc low-pass filter
// prevents aliasing before conversion to 16 kHz, including 44.1 kHz devices.
class PCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = [];
    this.position = 16;
    this.ratio = sampleRate / 16000;
    this.cutoff = Math.min(0.5, 8000 / sampleRate) * 0.9;
    this.frame = new ArrayBuffer(3200);
    this.view = new DataView(this.frame);
    this.count = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    for (let i = 0; i < channels[0].length; i++) {
      let value = 0;
      for (const channel of channels) value += channel[i];
      this.samples.push(value / channels.length);
    }
    while (this.position + 16 < this.samples.length) {
      const center = Math.floor(this.position);
      let value = 0;
      let weight = 0;
      for (let j = center - 15; j <= center + 16; j++) {
        const distance = j - this.position;
        const x = 2 * this.cutoff * distance;
        const sinc =
          Math.abs(x) < 1e-10 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        const window = 0.5 + 0.5 * Math.cos((Math.PI * distance) / 16);
        const coefficient = 2 * this.cutoff * sinc * window;
        value += this.samples[j] * coefficient;
        weight += coefficient;
      }
      value = Math.max(-1, Math.min(1, value / weight));
      this.view.setInt16(
        this.count * 2,
        Math.round(value * (value < 0 ? 32768 : 32767)),
        true,
      );
      this.count++;
      if (this.count === 1600) {
        this.port.postMessage(this.frame, [this.frame]);
        this.frame = new ArrayBuffer(3200);
        this.view = new DataView(this.frame);
        this.count = 0;
      }
      this.position += this.ratio;
    }
    const discard = Math.max(0, Math.floor(this.position) - 16);
    this.samples.splice(0, discard);
    this.position -= discard;
    return true;
  }
}

registerProcessor("pcm16-capture", PCMProcessor);
