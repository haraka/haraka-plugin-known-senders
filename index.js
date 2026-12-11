import * as tlds from '@haraka/tld'

export function register() {
  this.inherits('haraka-plugin-redis')

  this.load_sender_ini()

  this.register_hook('init_master', 'init_redis_plugin')
  this.register_hook('init_child', 'init_redis_plugin')

  this.register_hook('mail', 'is_authenticated')
  this.register_hook('rcpt_ok', 'check_recipient')
  this.register_hook('queue_ok', 'update_sender')
  this.register_hook('data_post', 'is_dkim_authenticated')
}

// Until the TLD lists load, every organizational domain is null. Haraka
// catches a throw from a hook only while the hook runs synchronously, so a
// throw after the await must be caught here or it stops the process.
async function after_tlds_load(plugin, next, connection, check, ...args) {
  try {
    await tlds.ready
  } catch (err) {
    connection.logerror(plugin, `TLD lists failed to load: ${err.message}`)
    return next()
  }
  if (!connection.transaction) return next()

  try {
    await check.call(plugin, next, connection, ...args)
  } catch (err) {
    connection.logerror(plugin, `${check.name}: ${err.message}`)
    next()
  }
}

export function load_sender_ini() {
  this.cfg = this.config.get('known-senders.ini', () => {
    this.load_sender_ini()
  })

  if (this.cfg.ignored_ods === undefined) this.cfg.ignored_ods = {}

  this.merge_redis_ini()
}

/*
 *                 Outbound Processing
 *
 * Identify and save to Redis domains the local users send email to
 *
 * Context: these functions run after a message has been queued.
 *
 */

export function update_sender(next, connection) {
  after_tlds_load(this, next, connection, record_recipient_domains)
}

async function record_recipient_domains(next, connection) {
  let sender_od
  let rcpt_domains

  const errNext = (err) => {
    connection.logerror(this, `update_sender: ${err}`)
    next(null, null, sender_od, rcpt_domains)
  }

  if (!connection.relaying) return next()
  const txn = connection.transaction

  sender_od = this.get_sender_domain_by_txn(txn)
  if (!sender_od) return errNext('no sender domain')
  if (sender_od in this.cfg.ignored_ods) return errNext(`ignored(${sender_od})`)

  rcpt_domains = this.get_recipient_domains_by_txn(txn)
  if (rcpt_domains.length === 0) {
    return errNext(`no rcpt ODs for ${sender_od}`)
  }

  // within this function, the sender is a local domain
  // and the recipient is an external domain
  try {
    const multi = this.db.multi()
    for (const rcptDomain of rcpt_domains) {
      multi.hIncrBy(sender_od, rcptDomain, 1)
    }

    const replies = await multi.exec()
    for (let i = 0; i < rcpt_domains.length; i++) {
      connection.loginfo(
        this,
        `saved ${sender_od} : ${rcpt_domains[i]} : ${replies[i]}`,
      )
    }
    next(null, null, sender_od, rcpt_domains)
  } catch (err) {
    connection.logerror(this, err)
    next()
  }
}

/**
 * @param {any} txn
 * @returns {string | null | undefined} the organizational domain of MAIL FROM
 */
export function get_sender_domain_by_txn(txn) {
  if (!txn.mail_from || !txn.mail_from.host) return
  const sender_od = tlds.get_organizational_domain(txn.mail_from.host)
  if (txn.mail_from.host !== sender_od) {
    this.logdebug(`sender: ${txn.mail_from.host} -> ${sender_od}`)
  }
  return sender_od
}

/**
 * @param {any} txn
 * @returns {string[]} the unique organizational domains of the recipients
 */
export function get_recipient_domains_by_txn(txn) {
  const rcpt_domains = []
  if (!txn.rcpt_to) return rcpt_domains

  for (const element of txn.rcpt_to) {
    if (!element.host) continue
    const rcpt_od = tlds.get_organizational_domain(element.host)
    if (!rcpt_od) continue
    if (element.host !== rcpt_od) {
      this.loginfo(`rcpt: ${element.host} -> ${rcpt_od}`)
    }
    if (!rcpt_domains.includes(rcpt_od)) rcpt_domains.push(rcpt_od)
  }
  return rcpt_domains
}

/*
 *                Inbound Processing
 *
 * Look for sender domains we can validate against something. Anything..
 *   FCrDNS, SPF, DKIM, verified TLS host name, etc..
 *
 * When verified / validated sender domains are found, check to see if
 * their recipients have ever sent mail to their domain.
 */

export function is_authenticated(next, connection) {
  after_tlds_load(this, next, connection, validate_sender)
}

function validate_sender(next, connection) {
  if (connection.relaying) return next()

  const sender_od = this.get_sender_domain_by_txn(connection.transaction)
  if (!sender_od) return next()
  if (sender_od in this.cfg.ignored_ods) return next()

  if (this.has_fcrdns_match(sender_od, connection)) {
    connection.logdebug(this, `+fcrdns: ${sender_od}`)
    return next(null, null, sender_od)
  }
  if (this.has_spf_match(sender_od, connection)) {
    connection.logdebug(this, `+spf: ${sender_od}`)
    return next(null, null, sender_od)
  }

  next()
}

/**
 * @param {any} connection
 * @returns {string | undefined} the sender OD that FCrDNS, SPF or DKIM validated
 */
export function get_validated_sender_od(connection) {
  if (!connection || !connection.transaction) return
  const txn_res = connection.transaction.results.get(this.name)
  if (!txn_res) return
  return txn_res.sender
}

/**
 * @param {any} connection
 * @returns {string[]} the recipient ODs seen in this transaction
 */
export function get_rcpt_ods(connection) {
  if (!connection) return []
  if (!connection.transaction) return []

  const txn_r = connection.transaction.results.get(this.name)
  if (!txn_r) return []

  return txn_r.rcpt_ods
}

/**
 * @param {any} connection
 * @returns {boolean} a recipient OD already matched a known sender
 */
export function already_matched(connection) {
  const res = connection.transaction.results.get(this)
  if (!res) return false
  return res.pass && res.pass.length ? true : false
}

export function check_recipient(next, connection, rcpt) {
  after_tlds_load(this, next, connection, lookup_recipient, rcpt)
}

async function lookup_recipient(next, connection, rcpt) {
  if (connection.relaying) return next()

  const errNext = (err) => {
    connection.logerror(this, `check_recipient: ${err}`)
    next()
  }

  if (!rcpt.host) return errNext('rcpt.host unset?')

  // reduce the host portion of the email address to an OD
  const rcpt_od = tlds.get_organizational_domain(rcpt.host)
  if (!rcpt_od) return errNext(`no rcpt od for ${rcpt.host}`)

  connection.transaction.results.push(this, { rcpt_ods: rcpt_od })

  // if no validated sender domain, there's nothing to do...yet
  const sender_od = this.get_validated_sender_od(connection)
  if (!sender_od) return next()
  if (sender_od in this.cfg.ignored_ods) return errNext(`ignored(${sender_od})`)

  // The sender OD is validated, check Redis for a match
  try {
    const reply = await this.db.hGet(rcpt_od, sender_od)
    connection.logdebug(this, `${rcpt_od} : ${sender_od} : ${reply}`)
    if (reply) {
      connection.transaction.results.add(this, { pass: rcpt_od, count: reply })
    }
    next(null, null, rcpt_od)
  } catch (err) {
    this.logerror(err)
    next()
  }
}

export function is_dkim_authenticated(next, connection) {
  after_tlds_load(this, next, connection, check_dkim_sender)
}

async function check_dkim_sender(next, connection) {
  if (connection.relaying) return next()

  let rcpt_ods = []

  const errNext = (err) => {
    connection.logerror(this, `is_dkim_authenticated: ${err}`)
    next(null, null, rcpt_ods)
  }
  const infoNext = (msg) => {
    connection.loginfo(this, `is_dkim_authenticated: ${msg}`)
    next(null, null, rcpt_ods)
  }

  if (this.already_matched(connection)) return infoNext('already matched')

  // Use validated sender OD if FCrDNS/SPF already ran; otherwise fall back
  // to the raw MAIL FROM domain so DKIM can serve as standalone auth.
  let sender_od = this.get_validated_sender_od(connection)
  if (!sender_od) {
    sender_od = this.get_sender_domain_by_txn(connection.transaction)
    if (!sender_od) return errNext('no sender_od')
  }
  if (sender_od in this.cfg.ignored_ods)
    return infoNext(`ignored(${sender_od})`)

  rcpt_ods = this.get_rcpt_ods(connection)
  if (!rcpt_ods || !rcpt_ods.length) return errNext('no rcpt_ods')

  const dkim = connection.transaction.results.get('dkim')
  if (!dkim) return infoNext('no dkim results')
  if (!dkim.pass || !dkim.pass.length) return infoNext('no dkim pass')

  try {
    const multi = this.db.multi()
    let dkim_matched = false

    for (const pas of dkim.pass) {
      const dkim_od = tlds.get_organizational_domain(pas)
      if (dkim_od === sender_od) {
        dkim_matched = true
        connection.transaction.results.add(this, {
          sender: sender_od,
          auth: 'dkim',
        })
        for (const rcptOd of rcpt_ods) {
          multi.hGet(rcptOd, sender_od)
        }
        break // one matching DKIM signature is enough
      }
    }

    if (!dkim_matched) return infoNext('no dkim pass matching sender_od')

    const replies = await multi.exec()
    for (let j = 0; j < rcpt_ods.length; j++) {
      if (!replies[j]) continue
      connection.transaction.results.add(this, {
        pass: rcpt_ods[j],
        count: replies[j],
        emit: true,
      })
    }
    next(null, null, rcpt_ods)
  } catch (err) {
    errNext(err)
  }
}

/**
 * @param {string | null | undefined} sender_od
 * @param {any} connection
 * @returns {boolean} the FCrDNS host shares the sender OD
 */
export function has_fcrdns_match(sender_od, connection) {
  if (!sender_od) return false
  const fcrdns = connection.results.get('fcrdns')
  if (!fcrdns) return false
  if (!fcrdns.fcrdns) return false

  connection.logdebug(this, fcrdns.fcrdns)

  let mail_host = fcrdns.fcrdns
  if (Array.isArray(mail_host)) mail_host = fcrdns.fcrdns[0]

  const fcrdns_od = tlds.get_organizational_domain(mail_host)
  if (fcrdns_od !== sender_od) return false

  connection.transaction.results.add(this, {
    sender: sender_od,
    auth: 'fcrdns',
    emit: true,
  })
  return true
}

/**
 * @param {string | null | undefined} sender_od
 * @param {any} connection
 * @returns {boolean} an SPF pass (HELO or MAIL FROM) shares the sender OD
 */
export function has_spf_match(sender_od, connection) {
  if (!sender_od) return false
  let spf = connection.results.get('spf')
  if (spf && spf.domain && spf.result === 'Pass') {
    // scope=helo (HELO/EHLO)
    if (tlds.get_organizational_domain(spf.domain) === sender_od) {
      connection.transaction.results.add(this, {
        sender: sender_od,
        auth: 'spf',
        emit: true,
      })
      return true
    }
  }

  spf = connection.transaction.results.get('spf')
  if (spf && spf.domain && spf.result === 'Pass') {
    // scope=mfrom (MAIL FROM)
    if (tlds.get_organizational_domain(spf.domain) === sender_od) {
      connection.transaction.results.add(this, {
        sender: sender_od,
        auth: 'spf',
        emit: true,
      })
      return true
    }
  }

  return false
}
