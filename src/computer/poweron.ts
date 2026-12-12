import dgram from 'node:dgram'

import { DEFAULTS } from '../constants.js'
import { ComputerDriverSettings } from '../types.js'
import { getWolBroadcastAddresses, parseMacAddress } from './settings.js'

type WolSendFailure = {
  address: string
  error: unknown
  macAddress: string
}

/**
 * Sends a magic packet for every MAC address. Each MAC must reach at least one
 * broadcast destination, or this rejects. Reports every failed destination to
 * `onSendFailure`, including those for MAC addresses that were sent elsewhere.
 */
export async function sendWakeOnLan(
  settings: ComputerDriverSettings,
  onSendFailure: (failure: WolSendFailure) => void = () => {}
) {
  await Promise.all(
    settings.macAddresses.map(async (macAddressString, index) => {
      const macAddress = parseMacAddress(macAddressString)
      const magicPacket = Buffer.alloc(6 + 16 * macAddress.length, 0xff)

      for (let magicIndex = 0; magicIndex < 16; magicIndex += 1) {
        macAddress.copy(magicPacket, 6 + magicIndex * macAddress.length)
      }

      const ipIndex = Math.min(index, settings.ipAddresses.length - 1)
      const wolBroadcastAddresses = getWolBroadcastAddresses(
        settings.ipAddresses[ipIndex] ?? ''
      )

      const results = await Promise.allSettled(
        wolBroadcastAddresses.map(address =>
          sendMagicPacket(magicPacket, address)
        )
      )

      for (const [resultIndex, result] of results.entries()) {
        if (result.status === 'rejected') {
          onSendFailure({
            address: wolBroadcastAddresses[resultIndex] ?? '',
            error: result.reason,
            macAddress: macAddressString,
          })
        }
      }

      if (results.every(result => result.status === 'rejected')) {
        throw results[0]?.reason
      }
    })
  )
}

function sendMagicPacket(magicPacket: Buffer, wolBroadcastAddress: string) {
  return new Promise<void>((resolve, reject) => {
    const socket = dgram.createSocket('udp4')

    socket.once('error', error => {
      socket.close()
      reject(error)
    })

    socket.bind(() => {
      socket.setBroadcast(true)
      socket.send(
        magicPacket,
        DEFAULTS.WOL_PORT,
        wolBroadcastAddress,
        error => {
          socket.close()

          if (error) {
            reject(error)
            return
          }

          resolve()
        }
      )
    })
  })
}
