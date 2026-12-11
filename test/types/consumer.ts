import * as ks from 'haraka-plugin-known-senders'

const rcpt_ods: string[] = ks.get_recipient_domains_by_txn({ rcpt_to: [] })
const sender_od: string | null | undefined = ks.get_sender_domain_by_txn({})
const matched: boolean = ks.has_spf_match('example.com', {})

const hooks: Array<(...args: any[]) => unknown> = [
  ks.register,
  ks.is_authenticated,
  ks.check_recipient,
  ks.update_sender,
  ks.is_dkim_authenticated,
]

// @ts-expect-error has_fcrdns_match needs a connection
ks.has_fcrdns_match('example.com')

export { rcpt_ods, sender_od, matched, hooks }
