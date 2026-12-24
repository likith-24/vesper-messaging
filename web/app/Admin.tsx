import { useEffect, useState, type FormEvent } from 'react'
import { ArrowUpRight, Plus, ShieldCheck, Users } from 'lucide-react'
import { api, message, type Account } from '../utils/api'
import { Avatar, Brand, Button, Input, Notice } from '../components/ui/ui'

type ListedAccount = Account & {role?: 'ADMIN' | 'USER'}

export default function AdminPanel() {
  const [authorized, setAuthorized] = useState<boolean | null>(null)
  const [accounts, setAccounts] = useState<ListedAccount[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const load = () => api<ListedAccount[]>('admin/accounts').then(setAccounts)

  useEffect(() => {
    api<{signedIn: boolean}>('admin/session').then(result => {
      setAuthorized(result.signedIn)
      if (result.signedIn) return load()
    }).catch(error => { setError(message(error)); setAuthorized(false) })
  }, [])

  async function signIn() {
    setBusy(true); setError('')
    try { await api('admin/session', 'POST'); await load(); setAuthorized(true) }
    catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }

  async function signOut() {
    try { await api('admin/session', 'DELETE'); setAuthorized(false); setAccounts([]); setStatus('') }
    catch (error) { setError(message(error)) }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    setBusy(true); setError(''); setStatus('')
    try {
      const account = await api<ListedAccount>('admin/accounts', 'POST', {name: values.get('name'), handle: values.get('handle')})
      setAccounts(list => [...list, account].sort((a, b) => Number(b.role === 'ADMIN') - Number(a.role === 'ADMIN') || a.name.localeCompare(b.name)))
      form.reset()
      setStatus(account.name + ' was created.')
    } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }

  return <><header className="topbar"><div className="topbar-inner"><Brand/><div className="header-actions">
    <Button asChild variant="ghost"><a href="/">User panel <ArrowUpRight size={15}/></a></Button>
    {authorized && <Button variant="outline" onClick={signOut}>Sign out</Button>}
  </div></div></header>
  <main className="main-shell admin-shell">
    <div className="page-heading"><div><p className="eyebrow"><ShieldCheck size={15}/> Local administration</p><h1>Test accounts</h1><p className="muted">Create identities for the local messenger.</p></div></div>
    <Notice>{error}</Notice>
    {authorized === null ? <p role="status">Loading admin panel…</p> : !authorized ? <section className="panel admin-login">
      <span className="empty-icon"><ShieldCheck size={28}/></span><h2>Administrator access</h2><p className="muted">Use the seeded local administrator.</p>
      <Button disabled={busy} onClick={signIn}>Enter admin panel</Button>
    </section> : <div className="admin-grid">
      <section className="panel admin-list"><div className="section-heading"><Users size={20}/><h2>Existing accounts</h2><span className="count">{accounts.length}</span></div>
        {accounts.map(account => <div className="person-row" key={account.id}><Avatar name={account.name}/><div><strong>{account.name}</strong><span className="muted">@{account.handle}</span></div>{account.role === 'ADMIN' && <span className="count">Admin</span>}</div>)}
      </section>
      <section className="panel admin-form"><h2>Create a user</h2><form onSubmit={create}>
        <label>Display name<Input name="name" placeholder="Alex Morgan" maxLength={80} required/></label>
        <label>Handle<Input name="handle" placeholder="alex" pattern="[a-zA-Z0-9_]{3,30}" maxLength={30} required/></label>
        <p className="field-note">3–30 letters, digits, or underscores.</p>
        <Button disabled={busy}><Plus size={17}/> Create user</Button>
        <p role="status" className="muted">{status}</p>
      </form></section>
    </div>}
  </main></>
}
