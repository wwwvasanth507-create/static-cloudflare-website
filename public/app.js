const CART_KEY = 'edgekart_cart_v1';
const WISHLIST_KEY = 'edgekart_wishlist_v1';

const state = {
  user: null,
  superAdminExists: true,
  categories: [
    'Electronics',
    'Fashion',
    'Home & Kitchen',
    'Books & Media',
    'Beauty & Care',
    'Sports & Fitness',
    'Gaming',
    'Grocery & Essentials',
  ],
  selectedCategory: 'All',
  products: [],
  productsById: new Map(),
  buckets: [],
  cart: [],
  wishlist: [],
  promoCode: '',
};

const el = {
  views: document.querySelectorAll('.view'),
  categoryStrip: document.getElementById('category-strip'),
  headerCategorySelect: document.getElementById('header-category-select'),
  headerSearchForm: document.getElementById('header-search-form'),
  headerSearchInput: document.getElementById('header-search-input'),
  filterSort: document.getElementById('filter-sort'),
  filterMaxPrice: document.getElementById('filter-max-price'),
  filterMaxPriceVal: document.getElementById('filter-max-price-val'),
  filterMinRating: document.getElementById('filter-min-rating'),
  filterInstock: document.getElementById('filter-instock'),
  resetFiltersBtn: document.getElementById('reset-filters-btn'),
  resultsSummary: document.getElementById('results-summary'),
  activeFilterPill: document.getElementById('active-filter-pill'),
  productGrid: document.getElementById('product-grid'),
  heroPoolSummary: document.getElementById('hero-pool-summary'),
  authGreeting: document.getElementById('auth-greeting'),
  authRoleLabel: document.getElementById('auth-role-label'),
  cartCount: document.getElementById('cart-count'),
  wishlistCount: document.getElementById('wishlist-count'),
  cartDrawer: document.getElementById('cart-drawer'),
  cartItemsList: document.getElementById('cart-items-list'),
  cartSubtotal: document.getElementById('cart-subtotal'),
  cartDiscount: document.getElementById('cart-discount'),
  cartShipping: document.getElementById('cart-shipping'),
  cartTotal: document.getElementById('cart-total'),
  promoInput: document.getElementById('promo-input'),
  productModal: document.getElementById('product-modal'),
  productModalBody: document.getElementById('product-modal-body'),
  checkoutModal: document.getElementById('checkout-modal'),
  checkoutForm: document.getElementById('checkout-form'),
  authModal: document.getElementById('auth-modal'),
  authModalContent: document.getElementById('auth-modal-content'),
  sellerAuthWarning: document.getElementById('seller-auth-warning'),
  sellerQuotaBanner: document.getElementById('seller-quota-banner'),
  uploadForm: document.getElementById('upload-product-form'),
  upCategory: document.getElementById('up-category'),
  upBucket: document.getElementById('up-bucket'),
  upImages: document.getElementById('up-images'),
  uploadPreviewGrid: document.getElementById('upload-preview-grid'),
  uploadSizeEstimate: document.getElementById('upload-size-estimate'),
  uploadStatusMsg: document.getElementById('upload-status-msg'),
  myProductsGrid: document.getElementById('my-products-grid'),
  adminAuthGate: document.getElementById('admin-auth-gate'),
  adminBucketsList: document.getElementById('admin-buckets-list'),
  adminOrdersList: document.getElementById('admin-orders-list'),
  myOrdersList: document.getElementById('my-orders-list'),
  wishlistGrid: document.getElementById('wishlist-grid'),
  toast: document.getElementById('toast'),
};

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMoney(n) {
  return `$${Number(n || 0).toFixed(2)}`;
}

function fmtBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.toast.classList.add('hidden'), 3400);
}

async function api(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function loadLocalCartAndWishlist() {
  try {
    state.cart = JSON.parse(localStorage.getItem(CART_KEY) || '[]');
    state.wishlist = JSON.parse(localStorage.getItem(WISHLIST_KEY) || '[]');
  } catch {
    state.cart = [];
    state.wishlist = [];
  }
}

function saveLocalCartAndWishlist() {
  localStorage.setItem(CART_KEY, JSON.stringify(state.cart));
  localStorage.setItem(WISHLIST_KEY, JSON.stringify(state.wishlist));
  updateHeaderBadges();
}

function updateHeaderBadges() {
  const count = state.cart.reduce((s, item) => s + item.quantity, 0);
  el.cartCount.textContent = String(count);
  el.wishlistCount.textContent = String(state.wishlist.length);
}

function switchView(name) {
  el.views.forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name === 'seller') renderSellerPortal();
  if (name === 'admin') renderAdminConsole();
  if (name === 'orders') loadMyOrders();
  if (name === 'wishlist') renderWishlist();
}

function renderCategoryControls() {
  const allCats = ['All', ...state.categories];
  el.categoryStrip.innerHTML = allCats
    .map(
      (cat) =>
        `<button class="cat-tab ${state.selectedCategory === cat ? 'active' : ''}" data-cat="${esc(cat)}">${esc(cat)}</button>`
    )
    .join('');

  el.categoryStrip.querySelectorAll('.cat-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedCategory = btn.dataset.cat;
      el.headerCategorySelect.value = state.selectedCategory;
      renderCategoryControls();
      switchView('store');
      loadProducts();
    });
  });

  el.headerCategorySelect.innerHTML = allCats
    .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)
    .join('');
  el.headerCategorySelect.value = state.selectedCategory;

  el.upCategory.innerHTML = state.categories
    .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)
    .join('');
}

function renderAuthHeader() {
  if (state.user) {
    el.authGreeting.textContent = state.user.name.split(' ')[0];
    el.authRoleLabel.textContent =
      state.user.role === 'super_admin' ? 'SUPER ADMIN' : 'Seller / Buyer';
  } else {
    el.authGreeting.textContent = 'Sign in';
    el.authRoleLabel.textContent = 'Account & Lists';
  }
}

async function refreshSession() {
  const [me, boot] = await Promise.all([
    api('/api/auth/me'),
    api('/api/auth/bootstrap-status'),
  ]);
  state.user = me.user;
  state.superAdminExists = boot.superAdminExists;
  renderAuthHeader();
}

function renderHeroBucketSummary() {
  const active = state.buckets.filter((b) => b.enabled && b.configured);
  const totalUsed = active.reduce((s, b) => s + b.usedBytes, 0);
  const totalMax = active.reduce((s, b) => s + b.maxBytes, 0);
  el.heroPoolSummary.textContent = `${active.length} Bucket${active.length === 1 ? '' : 's'} • ${fmtBytes(totalUsed)} / ${fmtBytes(totalMax)}`;
}

async function loadProducts() {
  const params = new URLSearchParams();
  const q = el.headerSearchInput.value.trim();
  if (q) params.set('q', q);
  if (state.selectedCategory !== 'All') params.set('category', state.selectedCategory);
  if (el.filterSort.value) params.set('sort', el.filterSort.value);
  if (Number(el.filterMaxPrice.value) < 1000) params.set('maxPrice', el.filterMaxPrice.value);
  if (el.filterMinRating.value) params.set('minRating', el.filterMinRating.value);
  if (el.filterInstock.checked) params.set('inStock', 'true');

  const data = await api(`/api/products?${params.toString()}`);
  state.products = data.items || [];
  state.buckets = data.buckets || [];
  if (data.categories) state.categories = data.categories;
  state.productsById = new Map(state.products.map((p) => [p.id, p]));

  renderHeroBucketSummary();
  el.resultsSummary.textContent = `Showing ${state.products.length} product${state.products.length === 1 ? '' : 's'} stored across Cloudflare R2`;
  el.activeFilterPill.textContent = state.selectedCategory !== 'All' ? `Category: ${state.selectedCategory}` : '';

  renderProductCards(el.productGrid, state.products, 'No matching products found. Try clearing filters or upload a new product!');
}

function renderProductCards(container, list, emptyText) {
  if (!list || list.length === 0) {
    container.innerHTML = `<div class="empty-box">${esc(emptyText)}</div>`;
    return;
  }

  container.innerHTML = list
    .map((p) => {
      const discount = p.mrp > p.price ? Math.round(((p.mrp - p.price) / p.mrp) * 100) : 0;
      const imgUrl = p.images?.[0]?.url || '';
      const wished = state.wishlist.includes(p.id);
      return `
        <article class="product-card" data-id="${esc(p.id)}">
          <div class="product-img-wrap open-detail">
            ${imgUrl ? `<img src="${esc(imgUrl)}" alt="${esc(p.title)}" loading="lazy" />` : ''}
            ${discount > 0 ? `<span class="discount-badge">${discount}% OFF</span>` : ''}
            <span class="bucket-pill">${esc(p.bucketId)}</span>
          </div>
          <div class="product-body">
            <div class="product-brand">${esc(p.brand)} • ${esc(p.category)}</div>
            <div class="product-title open-detail">${esc(p.title)}</div>
            <div class="rating-row">
              <span class="rating-pill">★ ${p.ratingAvg ? p.ratingAvg.toFixed(1) : 'New'}</span>
              <span class="muted">(${p.reviewCount} reviews)</span>
            </div>
            <div class="price-row">
              <span class="price-now">${fmtMoney(p.price)}</span>
              ${p.mrp > p.price ? `<span class="price-mrp">${fmtMoney(p.mrp)}</span>` : ''}
            </div>
            <div class="${p.stock > 0 ? 'stock-ok' : 'stock-out'}">
              ${p.stock > 0 ? `In Stock (${p.stock} left)` : 'Out of Stock'}
            </div>
            <div class="card-actions">
              <button class="btn btn-accent btn-sm add-cart-btn" style="flex:1;" ${p.stock <= 0 ? 'disabled' : ''}>Add to Cart</button>
              <button class="btn btn-ghost btn-sm wish-btn">${wished ? '♥' : '♡'}</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  container.querySelectorAll('.product-card').forEach((card) => {
    const product = state.productsById.get(card.dataset.id) || list.find((x) => x.id === card.dataset.id);
    if (!product) return;
    card.querySelectorAll('.open-detail').forEach((elClick) => {
      elClick.addEventListener('click', () => openProductDetail(product));
    });
    card.querySelector('.add-cart-btn')?.addEventListener('click', () => addToCart(product, 1));
    card.querySelector('.wish-btn')?.addEventListener('click', (e) => {
      toggleWishlist(product.id);
      e.currentTarget.textContent = state.wishlist.includes(product.id) ? '♥' : '♡';
    });
  });
}

function addToCart(product, qty = 1) {
  const existing = state.cart.find((c) => c.productId === product.id);
  if (existing) {
    existing.quantity = Math.min(product.stock, existing.quantity + qty);
  } else {
    state.cart.push({
      productId: product.id,
      title: product.title,
      brand: product.brand,
      price: product.price,
      imageUrl: product.images?.[0]?.url || '',
      quantity: qty,
    });
  }
  saveLocalCartAndWishlist();
  renderCart();
  showToast(`Added "${product.title}" to cart.`);
}

function toggleWishlist(productId) {
  if (state.wishlist.includes(productId)) {
    state.wishlist = state.wishlist.filter((id) => id !== productId);
  } else {
    state.wishlist.unshift(productId);
  }
  saveLocalCartAndWishlist();
}

function renderCart() {
  if (state.cart.length === 0) {
    el.cartItemsList.innerHTML = '<div class="empty-box">Your EdgeKart cart is empty.</div>';
  } else {
    el.cartItemsList.innerHTML = state.cart
      .map(
        (item, idx) => `
        <div class="cart-row">
          <img src="${esc(item.imageUrl)}" alt="" />
          <div style="flex:1;min-width:0;">
            <strong style="display:block;font-size:13.5px;">${esc(item.title)}</strong>
            <span class="muted">${fmtMoney(item.price)}</span>
            <div style="display:flex;gap:6px;margin-top:6px;align-items:center;">
              <button class="btn btn-ghost btn-sm qty-dec" data-idx="${idx}">-</button>
              <span>${item.quantity}</span>
              <button class="btn btn-ghost btn-sm qty-inc" data-idx="${idx}">+</button>
              <button class="btn btn-danger btn-sm qty-rem" data-idx="${idx}">Remove</button>
            </div>
          </div>
        </div>
      `
      )
      .join('');

    el.cartItemsList.querySelectorAll('.qty-dec').forEach((b) =>
      b.addEventListener('click', () => {
        const i = Number(b.dataset.idx);
        state.cart[i].quantity = Math.max(1, state.cart[i].quantity - 1);
        saveLocalCartAndWishlist();
        renderCart();
      })
    );
    el.cartItemsList.querySelectorAll('.qty-inc').forEach((b) =>
      b.addEventListener('click', () => {
        const i = Number(b.dataset.idx);
        state.cart[i].quantity += 1;
        saveLocalCartAndWishlist();
        renderCart();
      })
    );
    el.cartItemsList.querySelectorAll('.qty-rem').forEach((b) =>
      b.addEventListener('click', () => {
        state.cart.splice(Number(b.dataset.idx), 1);
        saveLocalCartAndWishlist();
        renderCart();
      })
    );
  }

  const subtotal = state.cart.reduce((s, i) => s + i.price * i.quantity, 0);
  const discount = state.promoCode === 'EDGE10' ? subtotal * 0.1 : 0;
  const after = Math.max(0, subtotal - discount);
  const shipping = state.cart.length === 0 || after >= 49 ? 0 : 4.99;
  const total = after + shipping;

  el.cartSubtotal.textContent = fmtMoney(subtotal);
  el.cartDiscount.textContent = `-${fmtMoney(discount)}`;
  el.cartShipping.textContent = shipping === 0 ? 'FREE' : fmtMoney(shipping);
  el.cartTotal.textContent = fmtMoney(total);
}

function openProductDetail(product) {
  const discount = product.mrp > product.price ? Math.round(((product.mrp - product.price) / product.mrp) * 100) : 0;
  el.productModalBody.innerHTML = `
    <div class="detail-grid">
      <div>
        <img id="dm-main-img" class="detail-main-img" src="${esc(product.images?.[0]?.url || '')}" alt="${esc(product.title)}" />
        <div class="detail-thumbs">
          ${(product.images || [])
            .map(
              (img, idx) =>
                `<img src="${esc(img.url)}" class="${idx === 0 ? 'active' : ''}" data-url="${esc(img.url)}" alt="" />`
            )
            .join('')}
        </div>
      </div>
      <div>
        <div class="product-brand">${esc(product.brand)} • ${esc(product.category)}</div>
        <h2 style="margin:6px 0;">${esc(product.title)}</h2>
        <div class="rating-row" style="margin-bottom:8px;">
          <span class="rating-pill">★ ${product.ratingAvg ? product.ratingAvg.toFixed(1) : 'New'}</span>
          <span class="muted">${product.reviewCount} ratings • Sold by ${esc(product.sellerName)}</span>
        </div>
        <div class="price-row" style="margin-bottom:10px;">
          <span class="price-now">${fmtMoney(product.price)}</span>
          ${discount > 0 ? `<span class="price-mrp">${fmtMoney(product.mrp)}</span> <strong style="color:#cc0c39;">(${discount}% off)</strong>` : ''}
        </div>
        <p style="font-size:14px;line-height:1.5;">${esc(product.description)}</p>
        ${
          product.highlights?.length
            ? `<ul style="padding-left:18px;font-size:13.5px;">${product.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>`
            : ''
        }
        <p class="muted">R2 Bucket: <strong>${esc(product.bucketId)}</strong> • Stock: <strong>${product.stock}</strong></p>
        <div style="display:flex;gap:10px;margin-top:12px;">
          <button id="dm-add-cart" class="btn btn-accent" ${product.stock <= 0 ? 'disabled' : ''}>Add to Cart</button>
          <button id="dm-buy-now" class="btn btn-blue" ${product.stock <= 0 ? 'disabled' : ''}>Buy Now</button>
        </div>
      </div>
    </div>
    <hr style="margin:20px 0;border:none;border-top:1px solid var(--border);" />
    <div class="detail-grid">
      <div>
        <h3>Customer Reviews</h3>
        ${
          product.reviews?.length
            ? product.reviews
                .map(
                  (r) => `
              <div style="border-bottom:1px solid #eef2f6;padding:8px 0;">
                <strong>★ ${r.rating} — ${esc(r.title)}</strong>
                <div class="muted">${esc(r.userName)}</div>
                <p style="margin:4px 0;font-size:13.5px;">${esc(r.comment)}</p>
              </div>
            `
                )
                .join('')
            : '<p class="muted">No reviews yet. Be the first to review!</p>'
        }
      </div>
      <div>
        <h3>Write a Review</h3>
        <form id="dm-review-form" class="upload-form">
          <label class="field">
            <span>Rating</span>
            <select id="rev-rating">
              <option value="5">5 ★ — Excellent</option>
              <option value="4">4 ★ — Very Good</option>
              <option value="3">3 ★ — Average</option>
              <option value="2">2 ★ — Fair</option>
              <option value="1">1 ★ — Poor</option>
            </select>
          </label>
          <label class="field"><span>Headline</span><input id="rev-title" required placeholder="Great value!" /></label>
          <label class="field"><span>Review</span><textarea id="rev-comment" rows="2" required></textarea></label>
          <button type="submit" class="btn btn-ghost btn-sm">Submit Review</button>
        </form>
      </div>
    </div>
  `;

  el.productModalBody.querySelectorAll('.detail-thumbs img').forEach((thumb) => {
    thumb.addEventListener('click', () => {
      document.getElementById('dm-main-img').src = thumb.dataset.url;
      el.productModalBody.querySelectorAll('.detail-thumbs img').forEach((t) => t.classList.remove('active'));
      thumb.classList.add('active');
    });
  });

  document.getElementById('dm-add-cart')?.addEventListener('click', () => addToCart(product, 1));
  document.getElementById('dm-buy-now')?.addEventListener('click', () => {
    addToCart(product, 1);
    el.productModal.classList.add('hidden');
    el.cartDrawer.classList.remove('hidden');
  });

  document.getElementById('dm-review-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.user) {
      openAuthModal('login');
      return;
    }
    try {
      const updated = await api(`/api/products/${encodeURIComponent(product.id)}/reviews`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rating: Number(document.getElementById('rev-rating').value),
          title: document.getElementById('rev-title').value,
          comment: document.getElementById('rev-comment').value,
        }),
      });
      await loadProducts();
      openProductDetail(updated.product);
      showToast('Review added!');
    } catch (err) {
      showToast(err.message);
    }
  });

  el.productModal.classList.remove('hidden');
}

function renderSellerPortal() {
  el.sellerAuthWarning.classList.toggle('hidden', Boolean(state.user));
  el.sellerQuotaBanner.innerHTML = state.buckets
    .map(
      (b) =>
        `<div class="quota-chip"><strong>${esc(b.id)}</strong> (${esc(b.bucketName)}): ${fmtBytes(b.usedBytes)} / ${fmtBytes(b.maxBytes)} • ${b.enabled ? 'Active' : 'Disabled'}</div>`
    )
    .join('');

  el.upBucket.innerHTML =
    '<option value="">Auto-Select Bucket with Most Free Space</option>' +
    state.buckets
      .filter((b) => b.enabled && b.configured)
      .map(
        (b) =>
          `<option value="${esc(b.id)}">${esc(b.id)} — ${fmtBytes(b.remainingBytes)} free</option>`
      )
      .join('');

  if (!state.user) {
    el.myProductsGrid.innerHTML = '<div class="empty-box">Sign in to manage your uploaded R2 products.</div>';
    return;
  }

  const mine = state.products.filter((p) => p.sellerId === state.user.sub || state.user.role === 'super_admin');
  if (mine.length === 0) {
    el.myProductsGrid.innerHTML = '<div class="empty-box">You have not uploaded any products yet.</div>';
    return;
  }

  el.myProductsGrid.innerHTML = mine
    .map(
      (p) => `
      <article class="product-card">
        <div class="product-img-wrap">
          <img src="${esc(p.images?.[0]?.url || '')}" alt="" />
          <span class="bucket-pill">${esc(p.bucketId)}</span>
        </div>
        <div class="product-body">
          <div class="product-title">${esc(p.title)}</div>
          <div class="muted">${fmtMoney(p.price)} • Stock: ${p.stock}</div>
          <div class="card-actions">
            <button class="btn btn-danger btn-sm del-prod-btn" data-id="${esc(p.id)}" style="width:100%;">Delete from R2</button>
          </div>
        </div>
      </article>
    `
    )
    .join('');

  el.myProductsGrid.querySelectorAll('.del-prod-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/products/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
        showToast('Product deleted and R2 bucket quota reclaimed.');
        await loadProducts();
        renderSellerPortal();
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

async function renderAdminConsole() {
  if (!state.user || state.user.role !== 'super_admin') {
    el.adminAuthGate.classList.remove('hidden');
    el.adminAuthGate.innerHTML = state.superAdminExists
      ? `<span>Sign in as <strong>Super Admin</strong> to set R2 bucket sizes and manage all orders.</span> <button id="gate-login-btn" class="btn btn-accent btn-sm">Super Admin Sign In</button>`
      : `<span>No Super Admin exists yet. Create the initial <strong>Super Admin</strong> account to manage R2 bucket limits.</span> <button id="gate-boot-btn" class="btn btn-accent btn-sm">Setup Super Admin</button>`;
    document.getElementById('gate-login-btn')?.addEventListener('click', () => openAuthModal('login'));
    document.getElementById('gate-boot-btn')?.addEventListener('click', () => openAuthModal('bootstrap'));
    el.adminBucketsList.innerHTML = '';
    el.adminOrdersList.innerHTML = '';
    return;
  }

  el.adminAuthGate.classList.add('hidden');
  try {
    const [bData, oData] = await Promise.all([api('/api/admin/buckets'), api('/api/admin/orders')]);
    state.buckets = bData.buckets;
    renderHeroBucketSummary();

    el.adminBucketsList.innerHTML = bData.buckets
      .map(
        (b) => `
        <div class="bucket-card" data-bucket="${esc(b.id)}">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong>${esc(b.label)} (${esc(b.id)})</strong>
            <span class="rating-pill" style="background:${b.enabled ? '#007600' : '#b12704'};">
              ${b.enabled ? 'ENABLED' : 'DISABLED'}
            </span>
          </div>
          <div class="muted">
            Cloudflare Account: <code>${esc(b.accountId)}</code> (1 bucket max/account)<br/>
            R2 Bucket Name: <code>${esc(b.bucketName)}</code> • Driver: <code>${esc(b.driver)}</code>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:${b.utilizationPercent}%;"></div>
          </div>
          <div style="display:flex;justify-content:space-between;font-size:13px;">
            <span>Used: <strong>${fmtBytes(b.usedBytes)}</strong> (${b.utilizationPercent}%)</span>
            <span>Quota: <strong>${fmtBytes(b.maxBytes)}</strong></span>
          </div>
          <div class="muted">Objects in R2: ${b.objectCount} • Products: ${b.productCount}</div>
          <form class="bucket-quota-form">
            <input type="number" class="q-val" min="1" step="any" value="${Math.max(1, Math.round(b.maxBytes / (1024 * 1024)))}" />
            <select class="q-unit">
              <option value="MB" selected>MB</option>
              <option value="GB">GB</option>
            </select>
            <label style="font-size:12.5px;display:flex;gap:4px;align-items:center;">
              <input type="checkbox" class="q-enabled" ${b.enabled ? 'checked' : ''} /> Active
            </label>
            <button type="submit" class="btn btn-blue btn-sm">Set Size</button>
          </form>
        </div>
      `
      )
      .join('');

    el.adminBucketsList.querySelectorAll('.bucket-quota-form').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const card = form.closest('.bucket-card');
        const bucketId = card.dataset.bucket;
        const sizeValue = Number(form.querySelector('.q-val').value);
        const unit = form.querySelector('.q-unit').value;
        const enabled = form.querySelector('.q-enabled').checked;
        try {
          await api(`/api/admin/buckets/${encodeURIComponent(bucketId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sizeValue, unit, enabled }),
          });
          showToast(`Updated ${bucketId} quota to ${sizeValue} ${unit}.`);
          renderAdminConsole();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    renderOrdersList(el.adminOrdersList, oData.orders, true);
  } catch (err) {
    showToast(err.message);
  }
}

function renderOrdersList(container, orders, isAdmin = false) {
  if (!orders || orders.length === 0) {
    container.innerHTML = '<div class="empty-box">No orders placed yet.</div>';
    return;
  }

  container.innerHTML = orders
    .map(
      (o) => `
      <div class="order-card">
        <div class="order-top">
          <div>
            <strong>${esc(o.id)}</strong> • <span class="muted">${new Date(o.createdAt).toLocaleString()}</span>
            <div class="muted">${esc(o.userName)} (${esc(o.userEmail)}) • ${esc(o.shippingAddress.city)}, ${esc(o.shippingAddress.state)}</div>
          </div>
          <div style="text-align:right;">
            <strong>${fmtMoney(o.total)}</strong>
            <div><span class="rating-pill">${esc(o.status)}</span></div>
          </div>
        </div>
        <div class="muted">
          ${o.items.map((i) => `${i.quantity}x ${esc(i.title)} (${fmtMoney(i.price)}) [${esc(i.bucketId)}]`).join(' • ')}
        </div>
        ${
          isAdmin
            ? `
          <div style="display:flex;gap:8px;align-items:center;">
            <span class="muted">Update status:</span>
            <select class="ord-status-sel" data-id="${esc(o.id)}">
              ${['Confirmed', 'Packed', 'Shipped', 'Delivered']
                .map((s) => `<option value="${s}" ${o.status === s ? 'selected' : ''}>${s}</option>`)
                .join('')}
            </select>
          </div>
        `
            : ''
        }
      </div>
    `
    )
    .join('');

  if (isAdmin) {
    container.querySelectorAll('.ord-status-sel').forEach((sel) => {
      sel.addEventListener('change', async () => {
        try {
          await api(`/api/admin/orders/${encodeURIComponent(sel.dataset.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: sel.value }),
          });
          showToast(`Order ${sel.dataset.id} -> ${sel.value}`);
        } catch (err) {
          showToast(err.message);
        }
      });
    });
  }
}

async function loadMyOrders() {
  if (!state.user) {
    el.myOrdersList.innerHTML = '<div class="empty-box">Please sign in to view your order history.</div>';
    return;
  }
  const data = await api('/api/orders');
  renderOrdersList(el.myOrdersList, data.orders, false);
}

function renderWishlist() {
  const items = state.wishlist.map((id) => state.productsById.get(id)).filter(Boolean);
  renderProductCards(el.wishlistGrid, items, 'Your wishlist is empty. Tap ♡ on any product to save it.');
}

function openAuthModal(mode = 'login') {
  if (state.user && mode !== 'bootstrap') {
    el.authModalContent.innerHTML = `
      <h2>Account Profile</h2>
      <p>Signed in as <strong>${esc(state.user.name)}</strong> (${esc(state.user.email)})</p>
      <p>Role: <strong>${esc(state.user.role)}</strong></p>
      <button id="do-logout-btn" class="btn btn-danger" style="width:100%;">Sign Out</button>
    `;
    document.getElementById('do-logout-btn')?.addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' });
      state.user = null;
      renderAuthHeader();
      el.authModal.classList.add('hidden');
      showToast('Signed out.');
      switchView('store');
    });
    el.authModal.classList.remove('hidden');
    return;
  }

  const isBoot = mode === 'bootstrap' && !state.superAdminExists;
  el.authModalContent.innerHTML = `
    <h2>${isBoot ? 'Setup Super Admin' : mode === 'register' ? 'Create EdgeKart Account' : 'Sign In to EdgeKart'}</h2>
    <form id="auth-form" class="upload-form">
      ${mode === 'register' || isBoot ? '<label class="field"><span>Full Name</span><input id="au-name" required /></label>' : ''}
      <label class="field"><span>Email</span><input id="au-email" type="email" required /></label>
      <label class="field"><span>Password (min 6 chars)</span><input id="au-pass" type="password" minlength="6" required /></label>
      <button type="submit" class="btn btn-accent" style="width:100%;">
        ${isBoot ? 'Create Super Admin' : mode === 'register' ? 'Register Seller / Buyer Account' : 'Sign In'}
      </button>
    </form>
    <div style="margin-top:12px;display:flex;gap:12px;flex-wrap:wrap;font-size:13px;">
      ${mode !== 'login' ? '<button id="sw-login" class="btn btn-ghost btn-sm">Have an account? Sign In</button>' : ''}
      ${mode !== 'register' ? '<button id="sw-reg" class="btn btn-ghost btn-sm">New user? Create Account</button>' : ''}
      ${!state.superAdminExists && mode !== 'bootstrap' ? '<button id="sw-boot" class="btn btn-ghost btn-sm">Setup Super Admin</button>' : ''}
    </div>
  `;

  document.getElementById('sw-login')?.addEventListener('click', () => openAuthModal('login'));
  document.getElementById('sw-reg')?.addEventListener('click', () => openAuthModal('register'));
  document.getElementById('sw-boot')?.addEventListener('click', () => openAuthModal('bootstrap'));

  document.getElementById('auth-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const endpoint = isBoot
      ? '/api/auth/bootstrap-admin'
      : mode === 'register'
        ? '/api/auth/register'
        : '/api/auth/login';
    try {
      const payload = {
        name: document.getElementById('au-name')?.value,
        email: document.getElementById('au-email').value,
        password: document.getElementById('au-pass').value,
      };
      const data = await api(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      state.user = { ...data.user, sub: data.user.id };
      if (isBoot) state.superAdminExists = true;
      renderAuthHeader();
      el.authModal.classList.add('hidden');
      showToast(`Welcome, ${data.user.name}!`);
      renderSellerPortal();
      if (document.getElementById('view-admin').classList.contains('active')) {
        renderAdminConsole();
      }
    } catch (err) {
      showToast(err.message);
    }
  });

  el.authModal.classList.remove('hidden');
}

function bindEvents() {
  document.getElementById('brand-home-btn').addEventListener('click', () => switchView('store'));
  document.querySelectorAll('.back-store-btn').forEach((b) =>
    b.addEventListener('click', () => switchView('store'))
  );

  document.getElementById('nav-auth-btn').addEventListener('click', () => openAuthModal('login'));
  document.getElementById('nav-seller-btn').addEventListener('click', () => switchView('seller'));
  document.getElementById('hero-upload-btn').addEventListener('click', () => switchView('seller'));
  document.getElementById('nav-admin-btn').addEventListener('click', () => switchView('admin'));
  document.getElementById('hero-admin-btn').addEventListener('click', () => switchView('admin'));
  document.getElementById('nav-orders-btn').addEventListener('click', () => switchView('orders'));
  document.getElementById('nav-wishlist-btn').addEventListener('click', () => switchView('wishlist'));
  document.getElementById('seller-open-auth-btn').addEventListener('click', () => openAuthModal('register'));

  el.headerSearchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    state.selectedCategory = el.headerCategorySelect.value;
    renderCategoryControls();
    switchView('store');
    loadProducts();
  });

  el.filterSort.addEventListener('change', loadProducts);
  el.filterMinRating.addEventListener('change', loadProducts);
  el.filterInstock.addEventListener('change', loadProducts);
  el.filterMaxPrice.addEventListener('input', () => {
    el.filterMaxPriceVal.textContent = el.filterMaxPrice.value;
  });
  el.filterMaxPrice.addEventListener('change', loadProducts);
  el.resetFiltersBtn.addEventListener('click', () => {
    el.headerSearchInput.value = '';
    state.selectedCategory = 'All';
    el.filterSort.value = 'featured';
    el.filterMaxPrice.value = '1000';
    el.filterMaxPriceVal.textContent = '1000';
    el.filterMinRating.value = '';
    el.filterInstock.checked = false;
    renderCategoryControls();
    loadProducts();
  });

  // Cart drawer
  document.getElementById('nav-cart-btn').addEventListener('click', () => {
    renderCart();
    el.cartDrawer.classList.remove('hidden');
  });
  document.getElementById('close-cart-btn').addEventListener('click', () =>
    el.cartDrawer.classList.add('hidden')
  );
  document.getElementById('apply-promo-btn').addEventListener('click', () => {
    state.promoCode = el.promoInput.value.trim().toUpperCase();
    renderCart();
    showToast(state.promoCode === 'EDGE10' ? 'EDGE10 applied (10% off)!' : 'Promo code not recognized.');
  });

  document.getElementById('proceed-checkout-btn').addEventListener('click', () => {
    if (state.cart.length === 0) return showToast('Your cart is empty.');
    if (!state.user) return openAuthModal('login');
    el.cartDrawer.classList.add('hidden');
    el.checkoutModal.classList.remove('hidden');
  });

  el.checkoutForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const orderData = await api('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: state.cart.map((c) => ({ productId: c.productId, quantity: c.quantity })),
          promoCode: state.promoCode || undefined,
          paymentMethod: document.getElementById('co-pay').value,
          shippingAddress: {
            fullName: document.getElementById('co-name').value,
            phone: document.getElementById('co-phone').value,
            line1: document.getElementById('co-line1').value,
            city: document.getElementById('co-city').value,
            state: document.getElementById('co-state').value,
            postalCode: document.getElementById('co-zip').value,
          },
        }),
      });
      state.cart = [];
      state.promoCode = '';
      saveLocalCartAndWishlist();
      el.checkoutModal.classList.add('hidden');
      showToast(`Order ${orderData.order.id} confirmed!`);
      await loadProducts();
      switchView('orders');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Upload image preview
  el.upImages.addEventListener('change', () => {
    const files = [...(el.upImages.files || [])];
    el.uploadPreviewGrid.innerHTML = '';
    let totalBytes = 0;
    for (const f of files) {
      totalBytes += f.size;
      const img = document.createElement('img');
      img.src = URL.createObjectURL(f);
      el.uploadPreviewGrid.appendChild(img);
    }
    el.uploadSizeEstimate.textContent = files.length
      ? `${files.length} image(s) selected • Total upload size: ${fmtBytes(totalBytes)}`
      : '';
  });

  // Product upload to R2
  el.uploadForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.user) {
      openAuthModal('login');
      return;
    }
    const fd = new FormData();
    fd.set('title', document.getElementById('up-title').value);
    fd.set('brand', document.getElementById('up-brand').value);
    fd.set('category', el.upCategory.value);
    fd.set('bucketId', el.upBucket.value);
    fd.set('price', document.getElementById('up-price').value);
    fd.set('mrp', document.getElementById('up-mrp').value || document.getElementById('up-price').value);
    fd.set('stock', document.getElementById('up-stock').value);
    fd.set('highlights', document.getElementById('up-highlights').value);
    fd.set('description', document.getElementById('up-description').value);
    for (const file of el.upImages.files || []) {
      fd.append('images', file);
    }

    el.uploadStatusMsg.textContent = 'Uploading product images & metadata to Cloudflare R2...';
    try {
      const res = await api('/api/products', { method: 'POST', body: fd });
      el.uploadForm.reset();
      el.uploadPreviewGrid.innerHTML = '';
      el.uploadSizeEstimate.textContent = '';
      el.uploadStatusMsg.textContent = `Stored in ${res.product.bucketId}!`;
      showToast(`"${res.product.title}" uploaded to R2 (${res.product.bucketId})!`);
      await loadProducts();
      renderSellerPortal();
    } catch (err) {
      el.uploadStatusMsg.textContent = err.message;
      showToast(err.message);
    }
  });

  document.getElementById('admin-recalc-btn').addEventListener('click', async () => {
    try {
      await api('/api/admin/buckets/recalculate', { method: 'POST' });
      showToast('Recalculated live R2 storage usage.');
      renderAdminConsole();
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('close-product-modal').addEventListener('click', () =>
    el.productModal.classList.add('hidden')
  );
  document.getElementById('close-checkout-modal').addEventListener('click', () =>
    el.checkoutModal.classList.add('hidden')
  );
  document.getElementById('close-auth-modal').addEventListener('click', () =>
    el.authModal.classList.add('hidden')
  );
}

async function init() {
  loadLocalCartAndWishlist();
  updateHeaderBadges();
  renderCategoryControls();
  bindEvents();
  await refreshSession();
  await loadProducts();
  renderCategoryControls();
}

init().catch((err) => showToast(err.message));
