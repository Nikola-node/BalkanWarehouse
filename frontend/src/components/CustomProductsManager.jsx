import { useEffect, useRef, useState } from 'react'
import { BACKEND_URL } from '../config'

const DEFAULT_COLOR_HEX = '#999999'

function randomColorId() {
  return Math.random().toString(36).slice(2, 10)
}

function emptySize() {
  return { id: randomColorId(), label: '', stockQty: '0' }
}

function emptyColor() {
  return { id: randomColorId(), nameSr: '', nameEn: '', hex: DEFAULT_COLOR_HEX, sizes: [emptySize()] }
}

function emptyForm() {
  return {
    model: '',
    descriptionSr: '',
    descriptionEn: '',
    price: '',
    priceCurrency: 'EUR',
    weight: '',
    nodeId: '',
    hasSizes: false,
    colors: [emptyColor()],
  }
}

// Walks the public category tree (same one the storefront's own filter uses)
// into a flat, indented list for a plain <select> - an admin picking a
// category for a custom product doesn't need the full collapsible tree UI,
// just every leaf and branch addressable by one id.
function flattenCategories(nodes, depth = 0, out = []) {
  for (const node of nodes) {
    out.push({ id: node.id, label: `${'— '.repeat(depth)}${node.name}` })
    if (node.children?.length) flattenCategories(node.children, depth + 1, out)
  }
  return out
}

// Self-contained "add/edit/delete custom product" admin panel - products
// created here are merged into the same catalog Promobox-sourced products
// come from (see backend/productCache.js), so they show up identically
// everywhere on the site: grids, search, category filters, product pages.
function CustomProductsManager({ token, forceLogout }) {
  const [products, setProducts] = useState([])
  const [loadingProducts, setLoadingProducts] = useState(false)
  const [categories, setCategories] = useState([])
  const [eurToRsdRate, setEurToRsdRate] = useState(null)
  const [editingId, setEditingId] = useState(null)
  const [form, setForm] = useState(emptyForm)
  const [selectedFile, setSelectedFile] = useState(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const [removeExistingImage, setRemoveExistingImage] = useState(false)
  const [existingImageUrl, setExistingImageUrl] = useState('')
  const [formError, setFormError] = useState('')
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState('')
  const fileInputRef = useRef(null)

  function loadProducts() {
    setLoadingProducts(true)
    return fetch(`${BACKEND_URL}/api/admin/custom-products`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (res.status === 401) {
          forceLogout()
          return null
        }
        return res.json()
      })
      .then((data) => {
        if (data) setProducts(data.items)
      })
      .finally(() => setLoadingProducts(false))
  }

  useEffect(() => {
    if (!token) return
    loadProducts()
    fetch(`${BACKEND_URL}/api/categories?lang=sr`)
      .then((res) => res.json())
      .then((data) => setCategories(flattenCategories(data)))
    // Lets the admin type a price in either currency - this is the same
    // rate (/api/settings, public) the storefront itself uses to show RSD
    // prices, so a product's RSD price here always matches what a customer
    // would actually see for it.
    fetch(`${BACKEND_URL}/api/settings`)
      .then((res) => res.json())
      .then((data) => setEurToRsdRate(data.eurToRsdRate))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  function resetForm() {
    setEditingId(null)
    setForm(emptyForm())
    setSelectedFile(null)
    setPreviewUrl('')
    setRemoveExistingImage(false)
    setExistingImageUrl('')
    setFormError('')
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  function startEdit(product) {
    setEditingId(product.id)
    setForm({
      model: product.model,
      descriptionSr: product.description?.sr || '',
      descriptionEn: product.description?.en || '',
      price: String(product.price),
      priceCurrency: 'EUR',
      weight: product.weight ? String(product.weight) : '',
      nodeId: product.nodeId,
      hasSizes: !!product.hasSizes,
      colors: product.colors.map((c) => ({
        id: c.id,
        nameSr: c.name.sr,
        nameEn: c.name.en,
        hex: c.hex,
        sizes: c.sizes.map((s) => ({ id: s.id, label: s.label, stockQty: String(s.stockQty) })),
      })),
    })
    setSelectedFile(null)
    setPreviewUrl('')
    setRemoveExistingImage(false)
    setExistingImageUrl(product.image ? `${BACKEND_URL}/uploads/custom-products/${product.image}` : '')
    setFormError('')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // Converts whatever's currently typed into the other currency instead of
  // just clearing the field, so switching units doesn't lose the admin's
  // work - uses the same EUR-ex-VAT * rate * 1.2 = RSD-incl-VAT relationship
  // the rest of the site already prices everything by.
  function switchPriceCurrency(nextCurrency) {
    setForm((f) => {
      if (f.priceCurrency === nextCurrency) return f
      const raw = Number(f.price)
      if (!Number.isFinite(raw) || !eurToRsdRate) return { ...f, priceCurrency: nextCurrency, price: '' }
      const converted =
        nextCurrency === 'RSD' ? raw * eurToRsdRate * 1.2 : raw / eurToRsdRate / 1.2
      return { ...f, priceCurrency: nextCurrency, price: String(Math.round(converted * 100) / 100) }
    })
  }

  function updateColor(index, patch) {
    setForm((f) => ({
      ...f,
      colors: f.colors.map((c, i) => (i === index ? { ...c, ...patch } : c)),
    }))
  }

  function addColor() {
    setForm((f) => ({ ...f, colors: [...f.colors, emptyColor()] }))
  }

  function removeColor(index) {
    setForm((f) => (f.colors.length <= 1 ? f : { ...f, colors: f.colors.filter((_, i) => i !== index) }))
  }

  function updateColorSize(colorIndex, sizeIndex, patch) {
    setForm((f) => ({
      ...f,
      colors: f.colors.map((c, i) =>
        i === colorIndex ? { ...c, sizes: c.sizes.map((s, j) => (j === sizeIndex ? { ...s, ...patch } : s)) } : c,
      ),
    }))
  }

  function addSizeToColor(colorIndex) {
    setForm((f) => ({
      ...f,
      colors: f.colors.map((c, i) => (i === colorIndex ? { ...c, sizes: [...c.sizes, emptySize()] } : c)),
    }))
  }

  function removeSizeFromColor(colorIndex, sizeIndex) {
    setForm((f) => ({
      ...f,
      colors: f.colors.map((c, i) => {
        if (i !== colorIndex || c.sizes.length <= 1) return c
        return { ...c, sizes: c.sizes.filter((_, j) => j !== sizeIndex) }
      }),
    }))
  }

  // Toggling off collapses every color back down to its one total-stock
  // entry instead of just discarding the size breakdown, so switching the
  // checkbox off and back on by mistake doesn't silently lose stock counts.
  function toggleHasSizes() {
    setForm((f) => {
      const nextHasSizes = !f.hasSizes
      if (nextHasSizes) return { ...f, hasSizes: nextHasSizes }
      const colors = f.colors.map((c) => {
        const total = c.sizes.reduce((sum, s) => sum + (Number(s.stockQty) || 0), 0)
        return { ...c, sizes: [{ id: randomColorId(), label: '', stockQty: String(total) }] }
      })
      return { ...f, hasSizes: nextHasSizes, colors }
    })
  }

  function handleFileSelect(e) {
    const file = e.target.files?.[0] || null
    setSelectedFile(file)
    setPreviewUrl(file ? URL.createObjectURL(file) : '')
    setRemoveExistingImage(false)
  }

  async function handleSubmit(e) {
    e.preventDefault()
    setFormError('')
    setSaving(true)
    try {
      const formData = new FormData()
      formData.append('model', form.model.trim())
      formData.append('description_sr', form.descriptionSr.trim())
      formData.append('description_en', form.descriptionEn.trim())
      formData.append('price', String(priceEur))
      formData.append('weight', form.weight)
      formData.append('nodeId', form.nodeId)
      formData.append('hasSizes', form.hasSizes ? '1' : '0')
      formData.append(
        'colors',
        JSON.stringify(
          form.colors.map((c) => ({
            id: c.id,
            name: { sr: c.nameSr.trim(), en: c.nameEn.trim() },
            hex: c.hex,
            sizes: c.sizes.map((s) => ({ id: s.id, label: s.label.trim(), stockQty: s.stockQty })),
          })),
        ),
      )
      if (selectedFile) formData.append('image', selectedFile)
      if (removeExistingImage) formData.append('removeImage', '1')

      const url = editingId
        ? `${BACKEND_URL}/api/admin/custom-products/${encodeURIComponent(editingId)}`
        : `${BACKEND_URL}/api/admin/custom-products`
      const res = await fetch(url, {
        method: editingId ? 'PUT' : 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
      })
      if (res.status === 401) {
        forceLogout()
        return
      }
      const data = await res.json()
      if (!res.ok) {
        setFormError(data.error || 'Čuvanje nije uspelo.')
        return
      }
      setProducts(data.items)
      resetForm()
    } catch {
      setFormError('Čuvanje nije uspelo.')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id) {
    if (!window.confirm('Obrisati ovaj proizvod? Ovo se ne može poništiti.')) return
    setDeletingId(id)
    try {
      const res = await fetch(`${BACKEND_URL}/api/admin/custom-products/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      })
      if (res.status === 401) {
        forceLogout()
        return
      }
      const data = await res.json()
      if (res.ok) {
        setProducts(data.items)
        if (editingId === id) resetForm()
      }
    } finally {
      setDeletingId('')
    }
  }

  // Whatever's typed, converted to the EUR-ex-VAT value the backend actually
  // stores (see parseCustomProductFields in server.js) - the admin can type
  // in either currency, but everything downstream always works in EUR
  // ex-VAT, same as every Promobox-sourced product.
  const rawPrice = Number(form.price)
  const priceEur =
    form.priceCurrency === 'EUR' ? rawPrice : Number.isFinite(rawPrice) && eurToRsdRate ? rawPrice / eurToRsdRate / 1.2 : NaN
  const priceRsdInclVat = Number.isFinite(priceEur) && eurToRsdRate ? (priceEur * eurToRsdRate * 1.2).toFixed(2) : null
  const priceEurInclVat = Number.isFinite(priceEur) ? (priceEur * 1.2).toFixed(2) : null

  return (
    <div className="admin-card admin-products-card">
      <h2>{editingId ? 'Izmeni proizvod' : 'Dodaj proizvod'}</h2>
      <p className="admin-hint">
        Proizvodi dodati ovde se prikazuju na sajtu na isti način kao i proizvodi iz Promobox kataloga - u pretrazi,
        kategorijama i na sopstvenoj strani. Količina na stanju se NE ažurira automatski posle porudžbine - potrebno je
        ručno smanjiti je ovde posle svake prodaje.
      </p>

      <form onSubmit={handleSubmit}>
        <label className="form-field">
          <span className="form-field-label">Naziv proizvoda (prikazuje se kao naslov i u adresi stranice)</span>
          <input
            type="text"
            value={form.model}
            onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
            required
          />
        </label>

        <label className="form-field">
          <span className="form-field-label">Kategorija</span>
          <select
            value={form.nodeId}
            onChange={(e) => setForm((f) => ({ ...f, nodeId: e.target.value }))}
            required
          >
            <option value="" disabled>
              Izaberite kategoriju
            </option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </label>

        <label className="form-field">
          <span className="form-field-label">Opis (srpski)</span>
          <textarea
            value={form.descriptionSr}
            onChange={(e) => setForm((f) => ({ ...f, descriptionSr: e.target.value }))}
          />
        </label>

        <label className="form-field">
          <span className="form-field-label">Opis (engleski)</span>
          <textarea
            value={form.descriptionEn}
            onChange={(e) => setForm((f) => ({ ...f, descriptionEn: e.target.value }))}
          />
        </label>

        <div className="form-field">
          <span className="form-field-label">
            Cena ({form.priceCurrency === 'EUR' ? 'EUR, bez PDV-a' : 'RSD, sa PDV-om'})
          </span>
          <div className="admin-products-price-row">
            <input
              type="number"
              step="0.01"
              min="0"
              value={form.price}
              onChange={(e) => setForm((f) => ({ ...f, price: e.target.value }))}
              required
            />
            <div className="admin-products-currency-toggle">
              <button
                type="button"
                className={form.priceCurrency === 'EUR' ? 'active' : ''}
                onClick={() => switchPriceCurrency('EUR')}
              >
                EUR
              </button>
              <button
                type="button"
                className={form.priceCurrency === 'RSD' ? 'active' : ''}
                onClick={() => switchPriceCurrency('RSD')}
                disabled={!eurToRsdRate}
              >
                RSD
              </button>
            </div>
          </div>
          {priceEurInclVat && (
            <span className="admin-hint">
              Cena koju vidi kupac: {priceEurInclVat} EUR{priceRsdInclVat ? ` (≈ ${priceRsdInclVat} RSD)` : ''}, sa
              PDV-om
            </span>
          )}
        </div>

        <label className="form-field">
          <span className="form-field-label">Težina (kg, opciono - koristi se za obračun dostave)</span>
          <input
            type="number"
            step="0.01"
            min="0"
            value={form.weight}
            onChange={(e) => setForm((f) => ({ ...f, weight: e.target.value }))}
          />
        </label>

        <label className="form-field">
          <span className="form-field-label">Slika proizvoda</span>
          <input ref={fileInputRef} type="file" accept="image/*" onChange={handleFileSelect} />
        </label>

        {(previewUrl || (existingImageUrl && !removeExistingImage)) && (
          <div className="admin-products-image-preview">
            <img src={previewUrl || existingImageUrl} alt="" />
            {!previewUrl && existingImageUrl && (
              <button type="button" className="admin-ads-remove" onClick={() => setRemoveExistingImage(true)} aria-label="Ukloni sliku">
                ×
              </button>
            )}
          </div>
        )}

        <label className="admin-products-has-sizes">
          <input type="checkbox" checked={form.hasSizes} onChange={toggleHasSizes} />
          Proizvod ima različite veličine (npr. S/M/L)
        </label>

        <div className="admin-products-colors">
          <span className="form-field-label">Boje</span>
          {form.colors.map((color, i) => (
            <div key={color.id} className="admin-products-color-group">
              <div className={`admin-products-color-row ${form.hasSizes ? 'has-sizes' : ''}`}>
                <input type="color" value={color.hex} onChange={(e) => updateColor(i, { hex: e.target.value })} />
                <input
                  type="text"
                  placeholder="Naziv (sr)"
                  value={color.nameSr}
                  onChange={(e) => updateColor(i, { nameSr: e.target.value })}
                  required
                />
                <input
                  type="text"
                  placeholder="Naziv (en)"
                  value={color.nameEn}
                  onChange={(e) => updateColor(i, { nameEn: e.target.value })}
                />
                {!form.hasSizes && (
                  <input
                    type="number"
                    min="0"
                    step="1"
                    placeholder="Na stanju"
                    value={color.sizes[0].stockQty}
                    onChange={(e) => updateColorSize(i, 0, { stockQty: e.target.value })}
                    required
                  />
                )}
                <button
                  type="button"
                  className="admin-products-color-remove"
                  onClick={() => removeColor(i)}
                  disabled={form.colors.length <= 1}
                  aria-label="Ukloni boju"
                >
                  ×
                </button>
              </div>

              {form.hasSizes && (
                <div className="admin-products-sizes">
                  {color.sizes.map((size, si) => (
                    <div key={size.id} className="admin-products-size-row">
                      <input
                        type="text"
                        placeholder="Veličina (npr. M)"
                        value={size.label}
                        onChange={(e) => updateColorSize(i, si, { label: e.target.value })}
                        required
                      />
                      <input
                        type="number"
                        min="0"
                        step="1"
                        placeholder="Na stanju"
                        value={size.stockQty}
                        onChange={(e) => updateColorSize(i, si, { stockQty: e.target.value })}
                        required
                      />
                      <button
                        type="button"
                        className="admin-products-color-remove"
                        onClick={() => removeSizeFromColor(i, si)}
                        disabled={color.sizes.length <= 1}
                        aria-label="Ukloni veličinu"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <button type="button" className="admin-orders-action" onClick={() => addSizeToColor(i)}>
                    + Dodaj veličinu
                  </button>
                </div>
              )}
            </div>
          ))}
          <button type="button" className="admin-orders-action" onClick={addColor}>
            + Dodaj boju
          </button>
        </div>

        {formError && <p className="admin-error">{formError}</p>}

        <div className="admin-products-form-actions">
          <button type="submit" className="add-to-cart" disabled={saving}>
            {saving ? 'Čuvanje...' : editingId ? 'Sačuvaj izmene' : 'Dodaj proizvod'}
          </button>
          {editingId && (
            <button type="button" className="admin-orders-action" onClick={resetForm}>
              Otkaži izmenu
            </button>
          )}
        </div>
      </form>

      <h2 className="admin-products-list-heading">Postojeći proizvodi</h2>
      {loadingProducts ? (
        <p>Učitavanje...</p>
      ) : products.length === 0 ? (
        <p className="admin-hint">Trenutno nema dodatih proizvoda.</p>
      ) : (
        <ul className="admin-products-list">
          {products.map((p) => (
            <li key={p.id} className="admin-products-item">
              <a
                className="admin-products-item-link"
                href={`/product/${encodeURIComponent(p.model)}`}
                target="_blank"
                rel="noopener noreferrer"
                title="Pogledaj stranicu proizvoda"
              >
                {p.image ? (
                  <img src={`${BACKEND_URL}/uploads/custom-products/${p.image}`} alt="" />
                ) : (
                  <div className="admin-products-item-noimage" />
                )}
                <div className="admin-products-item-info">
                  <strong>{p.model}</strong>
                  <span className="admin-hint">
                    {p.price} EUR ·{' '}
                    {p.colors.reduce((sum, c) => sum + c.sizes.reduce((s, sz) => s + sz.stockQty, 0), 0)} kom na stanju
                  </span>
                </div>
              </a>
              <div className="admin-products-item-actions">
                <button type="button" className="admin-orders-action" onClick={() => startEdit(p)}>
                  Izmeni
                </button>
                <button
                  type="button"
                  className="admin-orders-action admin-orders-action-void"
                  onClick={() => handleDelete(p.id)}
                  disabled={deletingId === p.id}
                >
                  Obriši
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default CustomProductsManager
