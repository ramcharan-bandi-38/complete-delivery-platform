'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { apiClient, createRealtimeSocket } from '../../lib/api-client';
import {
  Shield,
  Users,
  Truck,
  DollarSign,
  RotateCcw,
  LifeBuoy,
  Activity,
  CheckCircle,
  Ban,
  LogOut,
} from 'lucide-react';

export default function AdminControlDashboardPage() {
  const router = useRouter();
  const [tab, setTab] = useState<'OVERVIEW' | 'USERS_KYC' | 'REFUNDS' | 'SUPPORT' | 'FLEET'>('OVERVIEW');
  const [analytics, setAnalytics] = useState<any>(null);
  const [users, setUsers] = useState<any[]>([]);
  const [refunds, setRefunds] = useState<any[]>([]);
  const [tickets, setTickets] = useState<any[]>([]);
  const [liveFleet, setLiveFleet] = useState<Record<string, any>>({});
  const [health, setHealth] = useState<any>(null);

  const fetchAllAdminData = useCallback(async () => {
    try {
      const [anaRes, usrRes, refRes, tktRes, hlthRes] = await Promise.all([
        apiClient.get('/admin/analytics'),
        apiClient.get('/admin/users'),
        apiClient.get('/admin/refunds'),
        apiClient.get('/support/tickets'),
        apiClient.get('/health'),
      ]);
      setAnalytics(anaRes.data);
      setUsers(usrRes.data);
      setRefunds(refRes.data);
      setTickets(tktRes.data);
      setHealth(hlthRes.data);
    } catch {
      router.push('/login');
    }
  }, [router]);

  useEffect(() => {
    fetchAllAdminData();
    const socket = createRealtimeSocket();
    if (socket) {
      socket.on('fleet:driver:location', (telemetry) => {
        setLiveFleet((prev) => ({
          ...prev,
          [telemetry.driverId]: telemetry,
        }));
      });
    }
    return () => {
      socket?.disconnect();
    };
  }, [fetchAllAdminData]);

  const handleVerifyDriver = async (driverId: string, status: 'APPROVED' | 'REJECTED') => {
    await apiClient.patch(`/admin/drivers/${driverId}/verify`, { status });
    await fetchAllAdminData();
  };

  const handleVerifyMerchant = async (merchantId: string, status: 'APPROVED' | 'REJECTED') => {
    await apiClient.patch(`/admin/merchants/${merchantId}/verify`, { status });
    await fetchAllAdminData();
  };

  const handleToggleUserStatus = async (userId: string, currentStatus: string) => {
    const nextStatus = currentStatus === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    await apiClient.patch(`/admin/users/${userId}/status`, { status: nextStatus });
    await fetchAllAdminData();
  };

  const handleProcessRefund = async (refundId: string) => {
    await apiClient.post(`/payments/refunds/${refundId}/process`);
    await fetchAllAdminData();
  };

  const handleResolveTicket = async (ticketId: string) => {
    await apiClient.patch(`/admin/support/tickets/${ticketId}`, {
      status: 'RESOLVED',
      resolutionNotes: 'Resolved by Operations Admin after order & ledger verification.',
    });
    await fetchAllAdminData();
  };

  const handleLogout = async () => {
    await apiClient.post('/auth/logout').catch(() => {});
    localStorage.clear();
    router.push('/login');
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-xl bg-indigo-500/15 text-indigo-400">
            <Shield className="w-6 h-6" />
          </div>
          <div>
            <h1 className="font-bold text-lg text-white">Platform Admin Control Center</h1>
            <p className="text-xs text-slate-400">
              Node: {health?.instance || 'connecting...'} • PostgreSQL: {health?.postgres || '...'} • Redis: {health?.redis || '...'}
            </p>
          </div>
        </div>

        <button
          onClick={handleLogout}
          className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-rose-950 text-slate-300 hover:text-rose-300 text-xs font-medium flex items-center gap-1.5"
        >
          <LogOut className="w-4 h-4" /> Sign Out
        </button>
      </header>

      <main className="max-w-7xl mx-auto p-6">
        <div className="flex flex-wrap gap-2 mb-6 border-b border-slate-800 pb-3">
          {[
            { id: 'OVERVIEW', label: 'Analytics & Health', icon: Activity },
            { id: 'USERS_KYC', label: 'Users, KYC & Suspensions', icon: Users },
            { id: 'FLEET', label: 'Live Fleet Telemetry', icon: Truck },
            { id: 'REFUNDS', label: 'Refunds & Disputes', icon: RotateCcw },
            { id: 'SUPPORT', label: 'Support Tickets', icon: LifeBuoy },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id as any)}
                className={`px-4 py-2 rounded-xl text-sm font-medium flex items-center gap-2 transition ${
                  tab === item.id
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-900 text-slate-400 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4" />
                {item.label}
              </button>
            );
          })}
        </div>

        {tab === 'OVERVIEW' && analytics && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>GROSS GMV</span>
                  <DollarSign className="w-4 h-4 text-emerald-400" />
                </div>
                <p className="text-2xl font-bold text-white mt-2">
                  ₹{analytics.financials?.gross_merchandise_value || '0.00'}
                </p>
              </div>
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>NET COMMISSION</span>
                  <DollarSign className="w-4 h-4 text-indigo-400" />
                </div>
                <p className="text-2xl font-bold text-indigo-400 mt-2">
                  ₹{analytics.financials?.net_commission_revenue || '0.00'}
                </p>
              </div>
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>ORDERS TODAY</span>
                  <Activity className="w-4 h-4 text-amber-400" />
                </div>
                <p className="text-2xl font-bold text-white mt-2">
                  {analytics.financials?.orders_today || 0}
                </p>
              </div>
              <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5">
                <div className="flex items-center justify-between text-slate-400 text-xs">
                  <span>ONLINE DRIVERS (REDIS GEO)</span>
                  <Truck className="w-4 h-4 text-sky-400" />
                </div>
                <p className="text-2xl font-bold text-sky-400 mt-2">
                  {analytics.liveOnlineDriversCount || 0}
                </p>
              </div>
            </div>
          </div>
        )}

        {tab === 'USERS_KYC' && (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-950 text-slate-400 text-xs uppercase">
                <tr>
                  <th className="p-4">Role</th>
                  <th className="p-4">Name / Business</th>
                  <th className="p-4">Phone / Email</th>
                  <th className="p-4">KYC Status</th>
                  <th className="p-4">Account</th>
                  <th className="p-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {users.map((u) => (
                  <tr key={u.id}>
                    <td className="p-4 font-semibold text-xs">{u.role}</td>
                    <td className="p-4">
                      {u.customer_name || u.driver_name || u.business_name || 'Admin'}
                      {u.vehicle_number && (
                        <div className="text-xs text-slate-400">{u.vehicle_number}</div>
                      )}
                    </td>
                    <td className="p-4 text-slate-300">
                      {u.phone}
                      <div className="text-xs text-slate-500">{u.email}</div>
                    </td>
                    <td className="p-4">
                      {u.driver_kyc && (
                        <span className="px-2 py-1 rounded-md text-xs bg-slate-800">
                          {u.driver_kyc}
                        </span>
                      )}
                      {u.merchant_kyc && (
                        <span className="px-2 py-1 rounded-md text-xs bg-slate-800">
                          {u.merchant_kyc}
                        </span>
                      )}
                    </td>
                    <td className="p-4">
                      <span
                        className={`px-2 py-1 rounded-full text-xs font-semibold ${
                          u.status === 'ACTIVE'
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {u.status}
                      </span>
                    </td>
                    <td className="p-4 text-right space-x-2">
                      {u.driver_id && u.driver_kyc === 'PENDING' && (
                        <button
                          onClick={() => handleVerifyDriver(u.driver_id, 'APPROVED')}
                          className="px-2.5 py-1 rounded-lg bg-emerald-600 text-xs font-semibold inline-flex items-center gap-1"
                        >
                          <CheckCircle className="w-3.5 h-3.5" /> Approve KYC
                        </button>
                      )}
                      {u.merchant_id && u.merchant_kyc === 'PENDING' && (
                        <button
                          onClick={() => handleVerifyMerchant(u.merchant_id, 'APPROVED')}
                          className="px-2.5 py-1 rounded-lg bg-emerald-600 text-xs font-semibold inline-flex items-center gap-1"
                        >
                          <CheckCircle className="w-3.5 h-3.5" /> Approve Store
                        </button>
                      )}
                      {u.role !== 'ADMIN' && (
                        <button
                          onClick={() => handleToggleUserStatus(u.id, u.status)}
                          className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-rose-900 text-xs inline-flex items-center gap-1"
                        >
                          <Ban className="w-3.5 h-3.5" />
                          {u.status === 'ACTIVE' ? 'Suspend' : 'Activate'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'FLEET' && (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6">
            <h3 className="font-bold text-base mb-4">
              Real-Time Active Driver GPS Stream ({Object.keys(liveFleet).length} broadcasting)
            </h3>
            {Object.keys(liveFleet).length === 0 ? (
              <p className="text-sm text-slate-400">
                Listening on WebSocket channel <code>admin:fleet</code> for live driver GPS packets...
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {Object.values(liveFleet).map((drv: any) => (
                  <div
                    key={drv.driverId}
                    className="p-4 rounded-xl bg-slate-950 border border-slate-800 text-xs space-y-1"
                  >
                    <div className="font-mono text-sky-400 font-bold">Driver: {drv.driverId}</div>
                    <div>Lat: {drv.lat.toFixed(6)} | Lng: {drv.lng.toFixed(6)}</div>
                    <div>Speed: {(drv.speedMps * 3.6).toFixed(1)} km/h • Heading: {drv.heading}°</div>
                    <div>Active Order: {drv.orderId || 'Idle / Available'}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'REFUNDS' && (
          <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-950 text-slate-400 text-xs uppercase">
                <tr>
                  <th className="p-4">Order #</th>
                  <th className="p-4">Gateway</th>
                  <th className="p-4">Amount</th>
                  <th className="p-4">Reason</th>
                  <th className="p-4">Status</th>
                  <th className="p-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {refunds.map((r) => (
                  <tr key={r.id}>
                    <td className="p-4 font-mono text-xs">{r.order_number}</td>
                    <td className="p-4">{r.gateway}</td>
                    <td className="p-4 font-bold">₹{r.amount}</td>
                    <td className="p-4 text-slate-300">{r.reason}</td>
                    <td className="p-4">{r.status}</td>
                    <td className="p-4 text-right">
                      {r.status === 'PENDING' && (
                        <button
                          onClick={() => handleProcessRefund(r.id)}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-semibold"
                        >
                          Execute Gateway Refund
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'SUPPORT' && (
          <div className="space-y-3">
            {tickets.map((t) => (
              <div
                key={t.id}
                className="bg-slate-900 border border-slate-800 rounded-2xl p-5 flex items-center justify-between gap-4"
              >
                <div>
                  <div className="flex items-center gap-2 text-xs text-slate-400 mb-1">
                    <span className="font-mono text-indigo-400">{t.ticket_number}</span>
                    <span>• {t.user_role} ({t.phone})</span>
                    <span>• Status: {t.status}</span>
                  </div>
                  <h4 className="font-bold text-white">{t.subject}</h4>
                  <p className="text-sm text-slate-300 mt-1">{t.description}</p>
                </div>
                {t.status !== 'RESOLVED' && t.status !== 'CLOSED' && (
                  <button
                    onClick={() => handleResolveTicket(t.id)}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold shrink-0"
                  >
                    Mark Resolved
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
