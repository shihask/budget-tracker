import { supabase } from '@/lib/supabase'

function urlBase64ToUint8Array(base64String: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = atob(base64)
  const arr = new Uint8Array(rawData.length)
  for (let i = 0; i < rawData.length; i++) arr[i] = rawData.charCodeAt(i)
  return arr.buffer as ArrayBuffer
}

export function isPushSupported(): boolean {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  )
}

export function getPermissionState(): NotificationPermission | 'unsupported' {
  if (!isPushSupported()) return 'unsupported'
  return Notification.permission
}

export async function requestAndSubscribe(): Promise<'subscribed' | 'denied' | 'unsupported' | 'error'> {
  if (!isPushSupported()) return 'unsupported'

  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return 'denied'

  try {
    const reg = await navigator.serviceWorker.ready
    const vapidKey = import.meta.env.VITE_VAPID_PUBLIC_KEY
    if (!vapidKey) throw new Error('VAPID public key not configured')

    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidKey),
    })

    const { error } = await supabase.functions.invoke('push-subscribe', {
      body: {
        subscription: sub.toJSON(),
        device_hint: getDeviceHint(),
      },
    })
    if (error) throw error

    return 'subscribed'
  } catch (err) {
    console.error('Push subscribe failed:', err)
    return 'error'
  }
}

export async function unsubscribeFromPush(): Promise<void> {
  if (!isPushSupported()) return
  try {
    const reg = await navigator.serviceWorker.ready
    const sub = await reg.pushManager.getSubscription()
    if (sub) {
      await supabase.functions.invoke('push-subscribe', {
        body: { subscription: null },
      })
      await sub.unsubscribe()
    }
  } catch (err) {
    console.error('Push unsubscribe failed:', err)
  }
}

export type PushRepairResult = 'ok' | 'repaired' | 'skipped' | 'failed'

// Self-repair for "notifications on, but nothing arrives". iOS drops web-push
// subscriptions (Home Screen app re-added, data cleared), and push-send deletes
// a row once the push service answers 404/410 — yet `notifications_enabled`
// stays true, so the app looks on while no device can receive. Run once per app
// start while notifications are enabled:
//   - permission not granted on this device → skipped (needs a user prompt;
//     another device may be the subscribed one, so the setting is left alone)
//   - no browser subscription → subscribe again (permission is already granted,
//     no prompt) and save it through push-subscribe
//   - browser subscription the server doesn't hold → save it again
// Known limit: if the push service killed an endpoint the browser still holds,
// re-saving it doesn't revive it (push-send deletes it again on the next send).
export async function repairPushSubscription(): Promise<PushRepairResult> {
  if (!isPushSupported() || Notification.permission !== 'granted') return 'skipped'
  try {
    // getRegistration, not .ready: .ready never settles without a service worker (dev).
    const reg = await navigator.serviceWorker.getRegistration()
    if (!reg) return 'skipped'

    let sub = await reg.pushManager.getSubscription()
    if (sub) {
      const { data, error } = await supabase
        .from('push_subscriptions').select('id').eq('endpoint', sub.endpoint).maybeSingle()
      if (error) return 'skipped'   // offline or transient — try again next start
      if (data) return 'ok'
    } else {
      const vapidKey = import.meta.env.VITE_VAPID_PUBLIC_KEY
      if (!vapidKey) return 'skipped'
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey),
      })
    }

    const { error } = await supabase.functions.invoke('push-subscribe', {
      body: { subscription: sub.toJSON(), device_hint: getDeviceHint() },
    })
    if (error) throw error
    return 'repaired'
  } catch (err) {
    console.error('Push subscription repair failed:', err)
    return 'failed'
  }
}

function getDeviceHint(): string {
  const ua = navigator.userAgent
  if (/iPhone|iPad/.test(ua)) return 'iOS'
  if (/Android/.test(ua)) return 'Android'
  if (/Mac/.test(ua)) return 'macOS'
  if (/Windows/.test(ua)) return 'Windows'
  return 'Unknown'
}
