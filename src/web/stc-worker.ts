import { stcEmbed } from '../core/stc.ts'

self.onmessage = ({ data: { parity, cost, message } }: MessageEvent) => {
  const change = stcEmbed(parity, cost, message)
  self.postMessage(change, { transfer: [change.buffer] })
}
