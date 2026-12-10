'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { apiClient, createRealtimeSocket } from '../../lib/api-client';
import {
  Store,
  Package,
  ShoppingBag,
  TrendingUp,
  Plus,
  CheckCircle2,
  XCircle,
  Power,
  LogOut,
  RefreshCw,
  Trash2,
} from 'lucide-react';

export default function MerchantDashboardPage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<'ORDERS' | 'PRODUCTS' | 'STORE' | 'REPORTS'>('ORDERS');
  const [stores, setStores] = useState<any[]>([]);
  const [selectedStore, setSelectedStore] = useState<any>(null);
  const [orders, setOrders] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const [newProduct, setNewProduct] = useState({
    name: '',
    categoryId: '22222222-2222-2222-2222-222222222203',
    price: '',
    discountPrice: '',
    stockQuantity: '50',
    unit: '1 pack',
    description: '',
  });

  const [newStore, setNewStore] = useState({
    name: '',
    addressLine: '',
    city: 'Hyderabad',
    postalCode: '500081',
    latitude: '17.4435',
    longitude: '78.3772',
    prepTimeMinutes: '20',
  });

  const loadDashboardData = useCallback(async () => {
    try {
      const [storesRes, ordersRes] = await Promise.all([
        apiClient.get('/stores/merchant/mine'),
        apiClient.get('/orders/merchant/mine'),
      ]);
      setStores(storesRes.data);
      setOrders(ordersRes.data);

      if (storesRes.data.length > 0) {
        const primary = storesRes.data[0];
        setSelectedStore(primary);
        const detailsRes = await apiClient.get(`/stores/${primary.id}`);
        setProducts(detailsRes.data.products || []);
        setCategories(detailsRes.data.categories || []);
      }
    } catch {
      router.push('/login');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    loadDashboardData();
    const socket = createRealtimeSocket();
    if (socket) {
      socket.on('store:new_order', () => loadDashboardData());
      socket.on('order:driver_assigned', () => loadDashboardData());
    }
    return () => {
      socket?.disconnect();
    };
  }, [loadDashboardData]);

  const handleToggleStoreOpen = async () => {
    if (!selectedStore) return;
    const { data } = await apiClient.patch(`/stores/${selectedStore.id}`, {
      isOpen: !selectedStore.is_open,
    });
    setSelectedStore(data);
  };

  const handleCreateStore = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiClient.post('/stores', {
      ...newStore,
      latitude: parseFloat(newStore.latitude),
      longitude: parseFloat(newStore.longitude),
      prepTimeMinutes: parseInt(newStore.prepTimeMinutes, 10),
    });
    await loadDashboardData();
  };

  const handleOrderTransition = async (
    orderId: string,
    status: 'MERCHANT_ACCEPTED' | 'PREPARING' | 'READY_FOR_PICKUP',
  ) => {
    await apiClient.patch(`/orders/${orderId}/merchant-status`, { status });
    await loadDashboardData();
  };

  const handleRejectOrder = async (orderId: string) => {
    await apiClient.post(`/orders/${orderId}/cancel`, {
      reason: 'Rejected by merchant due to item unavailability',
    });
    await loadDashboardData();
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStore) return;
    await apiClient.post('/products', {
      storeId: selectedStore.id,
      categoryId: newProduct.categoryId,
      name: newProduct.name,
      description: newProduct.description,
      price: parseFloat(newProduct.price),
      discountPrice: newProduct.discountPrice ? parseFloat(newProduct.discountPrice) : undefined,
      stockQuantity: parseInt(newProduct.stockQuantity, 10),
      unit: newProduct.unit,
    });
    setNewProduct({
      name: '',
      categoryId: categories[0]?.id || '22222222-2222-2222-2222-222222222203',
      price: '',
      discountPrice: '',
      stockQuantity: '50',
      unit: '1 pack',
      description: '',
    });
    await loadDashboardData();
  };

  const handleToggleProductAvailability = async (product: any) => {
    await apiClient.patch(`/products/${product.id}`, {
      isAvailable: !product.is_available,
    });
    await loadDashboardData();
  };

  const handleDeleteProduct = async (productId: string) => {
    await apiClient.delete(`/products/${productId}`);
    await loadDashboardData();
  };

  const handleLogout = async () => {
    await apiClient.post('/auth/logout').catch(() => {});
    localStorage.clear();
    router.push('/login');
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-300 flex items-center justify-center">
        Loading Merchant Store Operations...
      </div>
    );
  }

  const deliveredOrders = orders.filter((o) => o.status === 'DELIVERED');
  const totalSales = deliveredOrders.reduce((acc, o) => acc + parseFloat(o.subtotal_amount), 0);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-emerald-500/15 text-emerald-400">
            <Store className="w-6 h-6" />
          </div>
          <div>
            <h1 className="font-bold text-lg text-white">
              {selectedStore ? selectedStore.name : 'Merchant Onboarding'}
            </h1>
            <p className="text-xs text-slate-400">
              {selectedStore
                ? `${selectedStore.address_line}, ${selectedStore.city}`
                : 'Create your first store profile'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {selectedStore && (
            <button
              onClick={handleToggleStoreOpen}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 border transition ${
                selectedStore.is_open
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
              }`}
            >
              <Power className="w-4 h-4" />
              {selectedStore.is_open ? 'STORE ONLINE' : 'STORE OFFLINE'}
            </button>
          )}
          <button
            onClick={loadDashboardData}
            className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300"
            title="Refresh"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          <button
            onClick={handleLogout}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-rose-950 text-slate-300 hover:text-rose-300 text-xs font-medium flex items-center gap-1.5"
          >
            <LogOut className="w-4 h-4" /> Logout
          </button>
        </div>
      </header>

      {!selectedStore ? (
        <main className="max-w-xl mx-auto p-6 mt-8 bg-slate-900 border border-slate-800 rounded-2xl">
          <h2 className="text-lg font-bold mb-4">Register Your Store Location</h2>
          <form onSubmit={handleCreateStore} className="space-y-3">
            <input
              required
              placeholder="Store Name"
              value={newStore.name}
              onChange={(e) => setNewStore({ ...newStore, name: e.target.value })}
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm"
            />
            <input
              required
              placeholder="Street Address"
              value={newStore.addressLine}
              onChange={(e) => setNewStore({ ...newStore, addressLine: e.target.value })}
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm"
            />
            <div className="grid grid-cols-2 gap-3">
              <input
                required
                placeholder="City"
                value={newStore.city}
                onChange={(e) => setNewStore({ ...newStore, city: e.target.value })}
                className="px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm"
              />
              <input
                required
                placeholder="Postal Code"
                value={newStore.postalCode}
                onChange={(e) => setNewStore({ ...newStore, postalCode: e.target.value })}
                className="px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <input
                required
                placeholder="Latitude (e.g. 17.4435)"
                value={newStore.latitude}
                onChange={(e) => setNewStore({ ...newStore, latitude: e.target.value })}
                className="px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm"
              />
              <input
                required
                placeholder="Longitude (e.g. 78.3772)"
                value={newStore.longitude}
                onChange={(e) => setNewStore({ ...newStore, longitude: e.target.value })}
                className="px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm"
              />
            </div>
            <button
              type="submit"
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 font-semibold text-sm"
            >
              Launch Store
            </button>
          </form>
        </main>
      ) : (
        <main className="max-w-7xl mx-auto p-6">
          <div className="flex gap-2 mb-6 border-b border-slate-800 pb-3">
            {[
              { id: 'ORDERS', label: 'Live Orders', icon: ShoppingBag },
              { id: 'PRODUCTS', label: 'Catalog & Inventory', icon: Package },
              { id: 'REPORTS', label: 'Sales Reports', icon: TrendingUp },
            ].map((tab) => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id as any)}
                  className={`px-4 py-2 rounded-xl text-sm font-medium flex items-center gap-2 transition ${
                    activeTab === tab.id
                      ? 'bg-emerald-600 text-white'
                      : 'bg-slate-900 text-slate-400 hover:text-white'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {tab.label}
                </button>
              );
            })}
          </div>

          {activeTab === 'ORDERS' && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {orders.map((order) => (
                <div
                  key={order.id}
                  className="bg-slate-900 border border-slate-800 rounded-2xl p-5 flex flex-col justify-between"
                >
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <span className="font-mono text-xs font-bold text-emerald-400">
                        {order.order_number}
                      </span>
                      <span className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-slate-800 text-slate-200">
                        {order.status}
                      </span>
                    </div>

                    <div className="space-y-1.5 mb-4 border-y border-slate-800 py-3 text-sm">
                      {(order.items || []).map((item: any, idx: number) => (
                        <div key={idx} className="flex justify-between text-slate-300">
                          <span>
                            {item.quantity}x {item.productName}
                          </span>
                          <span>₹{item.totalPrice}</span>
                        </div>
                      ))}
                    </div>

                    <div className="flex justify-between text-sm font-bold text-white mb-4">
                      <span>Total ({order.payment_method})</span>
                      <span>₹{order.total_amount}</span>
                    </div>
                  </div>

                  <div className="flex gap-2">
                    {order.status === 'PLACED' && (
                      <>
                        <button
                          onClick={() => handleOrderTransition(order.id, 'MERCHANT_ACCEPTED')}
                          className="flex-1 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold flex items-center justify-center gap-1"
                        >
                          <CheckCircle2 className="w-4 h-4" /> Accept
                        </button>
                        <button
                          onClick={() => handleRejectOrder(order.id)}
                          className="px-3 py-2 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 text-xs font-semibold flex items-center gap-1"
                        >
                          <XCircle className="w-4 h-4" /> Reject
                        </button>
                      </>
                    )}
                    {order.status === 'MERCHANT_ACCEPTED' && (
                      <button
                        onClick={() => handleOrderTransition(order.id, 'PREPARING')}
                        className="w-full py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-xs font-semibold"
                      >
                        Mark Preparing
                      </button>
                    )}
                    {(order.status === 'PREPARING' || order.status === 'DRIVER_ASSIGNED') && (
                      <button
                        onClick={() => handleOrderTransition(order.id, 'READY_FOR_PICKUP')}
                        className="w-full py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-semibold"
                      >
                        Ready for Driver Pickup
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {activeTab === 'PRODUCTS' && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <form
                onSubmit={handleCreateProduct}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3 h-fit"
              >
                <h3 className="font-bold text-base flex items-center gap-2">
                  <Plus className="w-4 h-4 text-emerald-400" /> Add New Product
                </h3>
                <input
                  required
                  placeholder="Product Name"
                  value={newProduct.name}
                  onChange={(e) => setNewProduct({ ...newProduct, name: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm"
                />
                <select
                  value={newProduct.categoryId}
                  onChange={(e) => setNewProduct({ ...newProduct, categoryId: e.target.value })}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm"
                >
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    required
                    type="number"
                    step="0.01"
                    placeholder="Price (₹)"
                    value={newProduct.price}
                    onChange={(e) => setNewProduct({ ...newProduct, price: e.target.value })}
                    className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm"
                  />
                  <input
                    type="number"
                    step="0.01"
                    placeholder="Discount Price"
                    value={newProduct.discountPrice}
                    onChange={(e) => setNewProduct({ ...newProduct, discountPrice: e.target.value })}
                    className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    required
                    type="number"
                    placeholder="Stock Qty"
                    value={newProduct.stockQuantity}
                    onChange={(e) => setNewProduct({ ...newProduct, stockQuantity: e.target.value })}
                    className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm"
                  />
                  <input
                    placeholder="Unit (e.g. 500g)"
                    value={newProduct.unit}
                    onChange={(e) => setNewProduct({ ...newProduct, unit: e.target.value })}
                    className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-sm"
                  />
                </div>
                <button
                  type="submit"
                  className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-sm font-semibold"
                >
                  Publish Product
                </button>
              </form>

              <div className="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden">
                <table className="w-full text-left text-sm">
                  <thead className="bg-slate-950 text-slate-400 text-xs uppercase">
                    <tr>
                      <th className="p-4">Product</th>
                      <th className="p-4">Price</th>
                      <th className="p-4">Stock</th>
                      <th className="p-4">Status</th>
                      <th className="p-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {products.map((prod) => (
                      <tr key={prod.id}>
                        <td className="p-4 font-medium text-white">
                          {prod.name}
                          <div className="text-xs text-slate-400">{prod.unit}</div>
                        </td>
                        <td className="p-4">
                          ₹{prod.discount_price || prod.price}
                          {prod.discount_price && (
                            <span className="ml-1.5 line-through text-xs text-slate-500">
                              ₹{prod.price}
                            </span>
                          )}
                        </td>
                        <td className="p-4">{prod.stock_quantity}</td>
                        <td className="p-4">
                          <button
                            onClick={() => handleToggleProductAvailability(prod)}
                            className={`px-2.5 py-1 rounded-full text-xs font-semibold ${
                              prod.is_available
                                ? 'bg-emerald-500/15 text-emerald-400'
                                : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            {prod.is_available ? 'In Stock' : 'Hidden'}
                          </button>
                        </td>
                        <td className="p-4 text-right">
                          <button
                            onClick={() => handleDeleteProduct(prod.id)}
                            className="p-1.5 rounded-lg hover:bg-rose-500/15 text-slate-400 hover:text-rose-400"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {activeTab === 'REPORTS' && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
                <p className="text-xs text-slate-400 uppercase">Completed Deliveries</p>
                <p className="text-3xl font-bold text-white mt-2">{deliveredOrders.length}</p>
              </div>
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
                <p className="text-xs text-slate-400 uppercase">Gross Product Sales</p>
                <p className="text-3xl font-bold text-emerald-400 mt-2">
                  ₹{totalSales.toFixed(2)}
                </p>
              </div>
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
                <p className="text-xs text-slate-400 uppercase">Store Rating</p>
                <p className="text-3xl font-bold text-amber-400 mt-2">
                  {selectedStore.rating_avg} ★ ({selectedStore.total_reviews})
                </p>
              </div>
            </div>
          )}
        </main>
      )}
    </div>
  );
}
