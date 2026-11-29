const { expect } = require('chai')
const { Agent } = require('../lib')

describe('rebase-conflict-resolution', function () {
  let agent
  let dbName

  before(async function () {
    agent = new Agent().auth()
    dbName = agent.dbName
  })

  const schema = [
    {
      '@type': 'Class',
      '@id': 'Thing',
      '@key': { '@type': 'Lexical', '@fields': ['k'] },
      '@base': 'Thing/',
      k: 'xsd:string',
      label: 'xsd:string',
      tags: { '@type': 'Set', '@class': 'xsd:string' },
      items: { '@type': 'List', '@class': 'xsd:string' },
      payload: { '@type': 'Optional', '@class': 'sys:JSON' },
    },
  ]

  const base = {
    '@type': 'Thing',
    k: 't',
    label: 'base',
    tags: ['x'],
    payload: { object: { '@id': 'application-owned', value: 1 } },
  }

  const request = promise => promise.ok(res => true)

  const setup = async (name, otherDoc, mainDoc, initial = base) => {
    const suffix = `${name}-${Math.random().toString(36).slice(2, 8)}`
    const local = `${dbName}-${suffix}`
    await request(agent.post('/api/db/admin/' + local).send({ label: suffix }))
    await request(agent.post(`/api/document/admin/${local}/local/branch/main?author=a&message=schema&graph_type=schema`).send(schema))
    await request(agent.post(`/api/document/admin/${local}/local/branch/main?author=a&message=base`).send(initial))
    await request(agent.post(`/api/branch/admin/${local}/local/branch/other`).send({
      origin: `admin/${local}/local/branch/main`,
    }))
    await request(agent.put(`/api/document/admin/${local}/local/branch/other?author=a&message=other`).send(otherDoc))
    await request(agent.put(`/api/document/admin/${local}/local/branch/main?author=a&message=main`).send(mainDoc))
    return local
  }

  const rebase = (local, resolution) => {
    const body = {
      rebase_from: `admin/${local}/local/branch/main`,
      author: 'a',
    }
    if (resolution) body.conflict_resolution = resolution
    return request(agent.post(`/api/rebase/admin/${local}/local/branch/other`).send(body))
  }

  it('rejects divergent Set writes by default', async function () {
    this.timeout(60000)
    const local = await setup(
      'strict',
      { ...base, tags: ['x', 'y'] },
      { ...base, tags: ['x', 'z'] },
    )
    const result = await rebase(local)
    expect(result.status).to.equal(409)
    expect(result.body['api:error']['@type']).to.equal('api:RebaseMergeConflict')
    expect(result.body['api:error']['api:path']).to.deep.equal(['tags'])
    expect(result.body['api:message']).to.include('conflict_resolution')
    expect(result.body['api:error']).to.not.have.property('api:base')
    expect(result.body['api:error']).to.not.have.property('api:ours')
    expect(result.body['api:error']).to.not.have.property('api:theirs')
  })

  it('unions divergent Set writes only when merge is selected', async function () {
    this.timeout(60000)
    const local = await setup(
      'merge',
      { ...base, tags: ['x', 'y'] },
      { ...base, label: 'main label', tags: ['x', 'z'] },
    )
    const result = await rebase(local, 'merge')
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const report = result.body['api:rebase_report'][0]['api:resolution_report']
    expect(report).to.deep.include({
      '@type': 'api:RebaseResolutionReport',
      'api:document': 'Thing/t',
      'api:path': ['tags'],
      'api:resolution': 'merge',
    })
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.status).to.equal(200)
    expect(doc.body.tags.slice().sort()).to.deep.equal(['x', 'y', 'z'])
    expect(doc.body.label).to.equal('main label')
  })

  it('unions additions to an initially empty Set', async function () {
    this.timeout(60000)
    const emptyBase = { ...base, tags: [] }
    const local = await setup(
      'empty-set',
      { ...base, tags: ['y'] },
      { ...base, tags: ['z'] },
      emptyBase,
    )
    const result = await rebase(local, 'merge')
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.tags.slice().sort()).to.deep.equal(['y', 'z'])
  })

  it('preserves application-owned ids in embedded JSON', async function () {
    this.timeout(60000)
    const local = await setup(
      'json-id',
      { ...base, label: 'other label' },
      { ...base, tags: ['x', 'z'] },
    )
    const result = await rebase(local, 'merge')
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.payload).to.deep.equal(base.payload)
  })

  it('replays raw JSON document writes', async function () {
    this.timeout(60000)
    const suffix = `raw-${Math.random().toString(36).slice(2, 8)}`
    const local = `${dbName}-${suffix}`
    await request(agent.post('/api/db/admin/' + local).send({ label: suffix, schema: false }))
    const baseRaw = { '@id': 'rawdoc', '@type': 'application-type', '@custom': 1, a: 1, b: 1 }
    await request(agent.post(`/api/document/admin/${local}/local/branch/main?author=a&message=base&raw_json=true`).send(baseRaw))
    await request(agent.post(`/api/branch/admin/${local}/local/branch/other`).send({
      origin: `admin/${local}/local/branch/main`,
    }))
    await request(agent.put(`/api/document/admin/${local}/local/branch/other?author=a&message=other&raw_json=true`).send({ ...baseRaw, a: 2 }))
    await request(agent.put(`/api/document/admin/${local}/local/branch/main?author=a&message=main&raw_json=true`).send({ ...baseRaw, b: 2, '@custom': 2 }))

    const result = await rebase(local, 'merge')
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=rawdoc&raw_json=true`))
    expect(doc.body.a).to.equal(2)
    expect(doc.body.b).to.equal(2)
    expect(doc.body['@type']).to.equal('application-type')
    expect(doc.body['@custom']).to.equal(2)
  })

  it('replays migrations that add fields with defaults', async function () {
    this.timeout(60000)
    const local = await setup(
      'migration',
      { ...base, label: 'other label' },
      { ...base, tags: ['x', 'z'] },
    )
    const migration = await request(agent.post(`/api/migration/admin/${local}/local/branch/main`).send({
      author: 'a',
      message: 'migration',
      operations: [{
        '@type': 'CreateClassProperty',
        class: 'Thing',
        property: 'req',
        type: { '@type': 'Mandatory', '@class': 'xsd:string' },
        default: 'dflt',
      }],
    }))
    expect(migration.status, `migration status: ${JSON.stringify(migration.body)}`).to.equal(200)

    const result = await rebase(local, 'merge')
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.req).to.equal('dflt')
    expect(doc.body.label).to.equal('other label')
  })

  it('replays target migrations before endpoint documents', async function () {
    this.timeout(60000)
    const local = await setup(
      'target-migration',
      { ...base, label: 'other label' },
      { ...base, tags: ['x', 'z'] },
    )
    const migration = await request(agent.post(`/api/migration/admin/${local}/local/branch/other`).send({
      author: 'a',
      message: 'migration',
      operations: [{
        '@type': 'CreateClassProperty',
        class: 'Thing',
        property: 'req',
        type: { '@type': 'Mandatory', '@class': 'xsd:string' },
        default: 'dflt',
      }],
    }))
    expect(migration.status, `migration status: ${JSON.stringify(migration.body)}`).to.equal(200)

    const result = await rebase(local, 'merge')
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.req).to.equal('dflt')
    expect(doc.body.label).to.equal('other label')
    expect(doc.body.tags.slice().sort()).to.deep.equal(['x', 'z'])
  })

  for (const winner of ['ours', 'theirs']) {
    it(`selects the ${winner} net document explicitly`, async function () {
      this.timeout(60000)
      const local = await setup(
        `winner-${winner}`,
        { ...base, label: 'target label' },
        { ...base, label: 'source label' },
      )
      const result = await rebase(local, winner)
      expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
      const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
      expect(doc.body.label).to.equal(winner === 'ours' ? 'source label' : 'target label')
    })
  }

  it('keeps cardinality-one fields non-unionable under merge', async function () {
    this.timeout(60000)
    const local = await setup(
      'scalar',
      { ...base, label: 'other label' },
      { ...base, label: 'main label' },
    )
    const result = await rebase(local, 'merge')
    expect(result.status).to.equal(409)
    expect(result.body['api:error']['@type']).to.equal('api:RebaseMergeConflict')
    expect(result.body['api:error']['api:path']).to.deep.equal(['label'])
  })

  it('accepts per-document merge selection', async function () {
    this.timeout(60000)
    const local = await setup(
      'per-document',
      { ...base, tags: ['x', 'y'] },
      { ...base, tags: ['x', 'z'] },
    )
    const result = await rebase(local, {
      default: 'error',
      documents: { merge: ['Thing/t'] },
    })
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.tags.slice().sort()).to.deep.equal(['x', 'y', 'z'])
  })
  const docPath = (local, branch) => `/api/document/admin/${local}/local/branch/${branch}`

  const write = async (local, branch, doc, message) => {
    await request(agent.put(`${docPath(local, branch)}?author=a&message=${message}`).send(doc))
  }

  const insertDoc = async (local, branch, doc, message) => {
    await request(agent.post(`${docPath(local, branch)}?author=a&message=${message}`).send(doc))
  }

  const removeDoc = async (local, branch, id, message) => {
    await request(agent.delete(docPath(local, branch)).query({ author: 'a', message, id }))
  }

  const setupBranches = async (name, initial, act, schemaDocuments = schema) => {
    const suffix = `${name}-${Math.random().toString(36).slice(2, 8)}`
    const local = `${dbName}-${suffix}`
    await request(agent.post('/api/db/admin/' + local).send({ label: suffix }))
    await request(agent.post(`/api/document/admin/${local}/local/branch/main?author=a&message=schema&graph_type=schema`).send(schemaDocuments))
    if (initial) {
      await request(agent.post(`/api/document/admin/${local}/local/branch/main?author=a&message=base`).send(initial))
    }
    await request(agent.post(`/api/branch/admin/${local}/local/branch/other`).send({
      origin: `admin/${local}/local/branch/main`,
    }))
    await act('other', local)
    await act('main', local)
    return local
  }

  it('converges identical net writes across divergent intermediate states', async function () {
    this.timeout(60000)
    const final = { ...base, label: 'same final' }
    const local = await setupBranches('identical', base, async (branch, db) => {
      if (branch === 'other') await write(db, branch, { ...base, label: 'intermediate' }, 'intermediate')
      await write(db, branch, final, 'final')
    })
    const result = await rebase(local)
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.label).to.equal('same final')
  })

  it('converges identical Set content written in different orders', async function () {
    this.timeout(60000)
    const local = await setupBranches('identical-set-order', base, async (branch, db) => {
      const tags = branch === 'other' ? ['x', 'y', 'z'] : ['z', 'y', 'x']
      await write(db, branch, { ...base, tags }, 'final')
    })
    const result = await rebase(local)
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.tags.slice().sort()).to.deep.equal(['x', 'y', 'z'])
  })

  it('rejects divergent raw JSON writes to one document by default', async function () {
    this.timeout(60000)
    const suffix = `raw-strict-${Math.random().toString(36).slice(2, 8)}`
    const local = `${dbName}-${suffix}`
    await request(agent.post('/api/db/admin/' + local).send({ label: suffix, schema: false }))
    const baseRaw = { '@id': 'rawdoc', '@type': 'application-type', a: 1, b: 1 }
    await request(agent.post(`/api/document/admin/${local}/local/branch/main?author=a&message=base&raw_json=true`).send(baseRaw))
    await request(agent.post(`/api/branch/admin/${local}/local/branch/other`).send({
      origin: `admin/${local}/local/branch/main`,
    }))
    await request(agent.put(`/api/document/admin/${local}/local/branch/other?author=a&message=other&raw_json=true`).send({ ...baseRaw, a: 2 }))
    await request(agent.put(`/api/document/admin/${local}/local/branch/main?author=a&message=main&raw_json=true`).send({ ...baseRaw, b: 2 }))

    const result = await rebase(local)
    expect(result.status).to.equal(409)
    expect(result.body['api:error']['@type']).to.equal('api:RebaseMergeConflict')
    expect(result.body['api:error']['api:document']).to.equal('terminusdb:///data/rawdoc')
  })

  it('rejects divergent writes to disjoint fields of one document by default', async function () {
    this.timeout(60000)
    const local = await setupBranches('strict-document', base, async (branch, db) => {
      await write(db, branch, branch === 'other' ? { ...base, label: 'other label' } : { ...base, tags: ['x', 'z'] }, branch)
    })
    const result = await rebase(local)
    expect(result.status).to.equal(409)
    expect(result.body['api:error']['@type']).to.equal('api:RebaseMergeConflict')
    expect(result.body['api:error']['api:document']).to.equal('Thing/t')
    expect(result.body['api:error']['api:path']).to.deep.equal([])
    expect(result.body['api:message']).to.include('conflict_resolution')
  })

  for (const resolution of [undefined, 'merge']) {
    it(`rejects Optional delete-versus-write${resolution ? ' under merge' : ' by default'}`, async function () {
      this.timeout(60000)
      const withoutPayload = { ...base }
      delete withoutPayload.payload
      const local = await setupBranches(`optional-delete-${resolution || 'strict'}`, base, async (branch, db) => {
        if (branch === 'other') await write(db, branch, withoutPayload, 'delete optional')
        else await write(db, branch, { ...base, payload: { object: { '@id': 'application-owned', value: 2 } } }, 'write optional')
      })
      const result = await rebase(local, resolution)
      expect(result.status).to.equal(409)
      expect(result.body['api:error']['@type']).to.equal('api:RebaseMergeConflict')
      expect(result.body['api:error']['api:document']).to.equal('Thing/t')
      expect(result.body['api:error']['api:path']).to.deep.equal(['payload'])
    })
  }

  it('converges identical inserts with the same id', async function () {
    this.timeout(60000)
    const inserted = { ...base, label: 'inserted' }
    const local = await setupBranches('insert-identical', null, async (branch, db) => {
      await insertDoc(db, branch, inserted, 'insert')
    })
    const result = await rebase(local)
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.label).to.equal('inserted')
  })

  it('rejects divergent inserts with the same id', async function () {
    this.timeout(60000)
    const local = await setupBranches('insert-divergent', null, async (branch, db) => {
      await insertDoc(db, branch, { ...base, label: `${branch} insert` }, 'insert')
    })
    const result = await rebase(local)
    expect(result.status).to.equal(409)
    expect(result.body['api:error']['@type']).to.equal('api:RebaseMergeConflict')
    expect(result.body['api:error']['api:document']).to.equal('Thing/t')
  })

  it('nets insert-then-delete away before overlap detection', async function () {
    this.timeout(60000)
    const local = await setupBranches('insert-delete-net', null, async (branch, db) => {
      if (branch === 'other') {
        await insertDoc(db, branch, { ...base, label: 'temporary', items: ['a', 'b'] }, 'insert')
        await removeDoc(db, branch, 'Thing/t', 'delete')
      } else {
        await insertDoc(db, branch, { ...base, label: 'source insert', items: ['c', 'd'] }, 'insert')
      }
    })
    const result = await rebase(local)
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.label).to.equal('source insert')
    expect(doc.body.items).to.deep.equal(['c', 'd'])
  })

  it('converges a reverted List write with a source edit', async function () {
    this.timeout(60000)
    const listBase = { ...base, items: ['a'] }
    const local = await setupBranches('reverted-list', listBase, async (branch, db) => {
      if (branch === 'other') {
        await write(db, branch, { ...listBase, items: ['b'] }, 'change list')
        await write(db, branch, listBase, 'restore list')
      } else {
        await write(db, branch, { ...listBase, label: 'source label' }, 'source edit')
      }
    })
    const result = await rebase(local)
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.label).to.equal('source label')
    expect(doc.body.items).to.deep.equal(['a'])
  })

  it('replays target edits before destructive migrations', async function () {
    this.timeout(60000)
    const requiredSchema = schema.map(doc => (doc['@id'] === 'Thing'
      ? { ...doc, req: 'xsd:string' }
      : doc))
    const requiredBase = { ...base, req: 'present' }
    const local = await setupBranches('target-destructive-migration', requiredBase, async (branch, db) => {
      if (branch === 'other') {
        await write(db, branch, { ...requiredBase, label: 'pre-migration' }, 'edit before migration')
        const migration = await request(agent.post(`/api/migration/admin/${db}/local/branch/other`).send({
          author: 'a',
          message: 'remove req',
          allow_destructive_migration: true,
          operations: [{ '@type': 'DeleteClassProperty', class: 'Thing', property: 'req' }],
        }))
        expect(migration.status, `migration status: ${JSON.stringify(migration.body)}`).to.equal(200)
      } else {
        await write(db, branch, { ...requiredBase, tags: ['x', 'z'] }, 'source edit')
      }
    }, requiredSchema)
    const result = await rebase(local, 'merge')
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const doc = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    expect(doc.body.label).to.equal('pre-migration')
    expect(doc.body).to.not.have.property('req')
    expect(doc.body.tags.slice().sort()).to.deep.equal(['x', 'z'])
  })

  it('converges deletion on both sides', async function () {
    this.timeout(60000)
    const local = await setupBranches('delete-delete', base, async (branch, db) => {
      await removeDoc(db, branch, 'Thing/t', 'delete')
    })
    const result = await rebase(local)
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
  })

  for (const direction of ['target-writes', 'source-writes']) {
    it(`rejects delete-versus-write when the ${direction}`, async function () {
      this.timeout(60000)
      const targetWrites = direction === 'target-writes'
      const local = await setupBranches(direction, base, async (branch, db) => {
        const writes = targetWrites === (branch === 'other')
        if (writes) await write(db, branch, { ...base, label: `${branch} label` }, 'write')
        else await removeDoc(db, branch, 'Thing/t', 'delete')
      })
      const result = await rebase(local, 'merge')
      expect(result.status).to.equal(409)
      expect(result.body['api:error']['@type']).to.equal('api:RebaseMergeConflict')
      expect(result.body['api:error']['api:document']).to.equal('Thing/t')
    })
  }

  for (const winner of ['ours', 'theirs']) {
    it(`accepts ${winner} for delete-versus-write`, async function () {
      this.timeout(60000)
      const local = await setupBranches(`delete-write-${winner}`, base, async (branch, db) => {
        if (branch === 'other') await removeDoc(db, branch, 'Thing/t', 'delete')
        else await write(db, branch, { ...base, label: 'source label' }, 'write')
      })
      const result = await rebase(local, winner)
      expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
      const credentials = Buffer.from([agent.user, agent.password].join(':')).toString('base64')
      const response = await fetch(`${agent.baseUrl}/api/document/admin/${local}/local/branch/other?id=Thing/t`, {
        headers: { Authorization: `Basic ${credentials}` },
      })
      if (winner === 'ours') {
        expect(response.status).to.equal(200)
        expect((await response.json()).label).to.equal('source label')
      } else {
        expect(await response.text()).to.include('Document not found')
      }
    })
  }

  it('replays non-intersecting writes without document merging', async function () {
    this.timeout(60000)
    const otherBase = { ...base, k: 'u' }
    const local = await setupBranches('non-overlap', [base, otherBase], async (branch, db) => {
      if (branch === 'other') await write(db, branch, { ...base, label: 'other label' }, 'other')
      else await write(db, branch, { ...otherBase, label: 'main label' }, 'main')
    })
    const result = await rebase(local)
    expect(result.status, `rebase status: ${JSON.stringify(result.body)}`).to.equal(200)
    const first = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/t`))
    const second = await request(agent.get(`/api/document/admin/${local}/local/branch/other?id=Thing/u`))
    expect(first.body.label).to.equal('other label')
    expect(second.body.label).to.equal('main label')
  })
})
