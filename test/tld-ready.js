import assert from 'node:assert'
import { describe, it } from 'node:test'

import { Address } from '@haraka/email-address'
import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import * as tlds from '@haraka/tld'

describe('before the TLD lists load', () => {
  it('is_authenticated waits for them', async () => {
    const plugin = makePlugin('index')
    const connection = makeConnection({ withTxn: true })
    connection.transaction.mail_from = new Address('<john@validated-test.com>')
    connection.results.add(
      { name: 'fcrdns' },
      { fcrdns: 'mail.validated-test.com' },
    )

    assert.equal(tlds.get_organizational_domain('validated-test.com'), null)

    const sender_od = await new Promise((resolve) => {
      plugin.is_authenticated((code, msg, od) => resolve(od), connection)
    })
    assert.equal(sender_od, 'validated-test.com')
  })
})
