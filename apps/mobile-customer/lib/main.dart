import 'package:flutter/material.dart';
import 'package:dio/dio.dart';
import 'package:uuid/uuid.dart';
import 'core/api_client.dart';
import 'features/auth/auth_screen.dart';
import 'features/tracking/map_tracking_screen.dart';

void main() {
  runApp(const CustomerDeliveryApp());
}

class CustomerDeliveryApp extends StatefulWidget {
  const CustomerDeliveryApp({super.key});

  @override
  State<CustomerDeliveryApp> createState() => _CustomerDeliveryAppState();
}

class _CustomerDeliveryAppState extends State<CustomerDeliveryApp> {
  bool _authenticated = false;
  bool _checkingAuth = true;

  @override
  void initState() {
    super.initState();
    _checkToken();
  }

  Future<void> _checkToken() async {
    final token = await ApiClient().getAccessToken();
    setState(() {
      _authenticated = token != null && token.isNotEmpty;
      _checkingAuth = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'QuickDrop Customer',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(seedColor: Colors.indigo),
        useMaterial3: true,
      ),
      home: _checkingAuth
          ? const Scaffold(body: Center(child: CircularProgressIndicator()))
          : (_authenticated
              ? CustomerHomeShell(
                  onLogout: () async {
                    await ApiClient().dio.post('/auth/logout').catchError((_) => Response(requestOptions: RequestOptions()));
                    await ApiClient().clearSession();
                    setState(() => _authenticated = false);
                  },
                )
              : CustomerAuthScreen(
                  onAuthenticated: () => setState(() => _authenticated = true),
                )),
    );
  }
}

class CustomerHomeShell extends StatefulWidget {
  final VoidCallback onLogout;
  const CustomerHomeShell({super.key, required this.onLogout});

  @override
  State<CustomerHomeShell> createState() => _CustomerHomeShellState();
}

class _CustomerHomeShellState extends State<CustomerHomeShell> {
  int _tabIndex = 0;
  List<dynamic> _stores = [];
  List<dynamic> _products = [];
  List<dynamic> _addresses = [];
  Map<String, dynamic>? _selectedAddress;
  Map<String, dynamic> _cart = {'items': [], 'subtotal': 0.0};
  List<dynamic> _orders = [];
  String _searchQuery = '';
  String _selectedPaymentMethod = 'COD';

  @override
  void initState() {
    super.initState();
    _bootstrapData();
  }

  Future<void> _bootstrapData() async {
    await Future.wait([
      _loadAddresses(),
      _loadStoresAndProducts(),
      _loadCart(),
      _loadOrders(),
    ]);
  }

  Future<void> _loadAddresses() async {
    try {
      final res = await ApiClient().dio.get('/locations/addresses');
      final list = res.data as List<dynamic>;
      setState(() {
        _addresses = list;
        if (list.isNotEmpty && _selectedAddress == null) {
          _selectedAddress = list.first;
        }
      });
    } catch (_) {}
  }

  Future<void> _loadStoresAndProducts() async {
    final lat = (_selectedAddress?['latitude'] as num?)?.toDouble() ?? 17.4435;
    final lng = (_selectedAddress?['longitude'] as num?)?.toDouble() ?? 78.3772;
    try {
      final results = await Future.wait([
        ApiClient().dio.get('/stores/nearby', queryParameters: {
          'lat': lat,
          'lng': lng,
          'radiusKm': 15,
          if (_searchQuery.isNotEmpty) 'search': _searchQuery,
        }),
        ApiClient().dio.get('/products', queryParameters: {
          if (_searchQuery.isNotEmpty) 'q': _searchQuery,
        }),
      ]);
      setState(() {
        _stores = results[0].data;
        _products = results[1].data;
      });
    } catch (_) {}
  }

  Future<void> _loadCart() async {
    try {
      final res = await ApiClient().dio.get('/cart');
      setState(() => _cart = res.data);
    } catch (_) {}
  }

  Future<void> _loadOrders() async {
    try {
      final res = await ApiClient().dio.get('/orders/customer/mine');
      setState(() => _orders = res.data);
    } catch (_) {}
  }

  Future<void> _addToCart(String productId) async {
    try {
      final res = await ApiClient().dio.post('/cart/items', data: {
        'productId': productId,
        'quantity': 1,
        'clearExistingCart': true,
      });
      setState(() => _cart = res.data);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Added item to cart')),
        );
      }
    } on DioException catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e.response?.data?['message']?.toString() ?? 'Could not add item')),
        );
      }
    }
  }

  Future<void> _placeOrder() async {
    if (_selectedAddress == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Please select a delivery address first')),
      );
      return;
    }

    try {
      final idempotencyKey = const Uuid().v4();
      final res = await ApiClient().dio.post(
        '/orders',
        data: {
          'deliveryAddressId': _selectedAddress!['id'],
          'paymentMethod': _selectedPaymentMethod,
        },
        options: Options(headers: {'Idempotency-Key': idempotencyKey}),
      );

      final createdOrder = res.data;
      if (_selectedPaymentMethod == 'RAZORPAY' || _selectedPaymentMethod == 'CASHFREE') {
        await ApiClient().dio.post('/payments/initiate', data: {
          'orderId': createdOrder['id'],
          'gateway': _selectedPaymentMethod,
        });
      }

      await _loadCart();
      await _loadOrders();
      setState(() => _tabIndex = 2);

      if (mounted) {
        Navigator.push(
          context,
          MaterialPageRoute(builder: (_) => LiveOrderTrackingScreen(order: createdOrder)),
        );
      }
    } on DioException catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e.response?.data?['message']?.toString() ?? 'Checkout failed')),
        );
      }
    }
  }

  Future<void> _cancelOrder(String orderId) async {
    try {
      await ApiClient().dio.post('/orders/$orderId/cancel', data: {
        'reason': 'Cancelled by customer from mobile app',
      });
      await _loadOrders();
    } on DioException catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(e.response?.data?['message']?.toString() ?? 'Cannot cancel order')),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final cartItems = (_cart['items'] as List<dynamic>? ?? []);

    return Scaffold(
      appBar: AppBar(
        title: GestureDetector(
          onTap: () => Navigator.push(
            context,
            MaterialPageRoute(
              builder: (_) => AddressPickerScreen(
                onAddressSaved: (addr) async {
                  setState(() => _selectedAddress = addr);
                  await _loadAddresses();
                  await _loadStoresAndProducts();
                },
              ),
            ),
          ),
          child: Row(
            children: [
              const Icon(Icons.location_on, size: 18, color: Colors.indigo),
              const SizedBox(width: 4),
              Expanded(
                child: Text(
                  _selectedAddress != null
                      ? '${_selectedAddress!['label']}: ${_selectedAddress!['street_address']}'
                      : 'Tap to set delivery location',
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
                ),
              ),
            ],
          ),
        ),
        actions: [
          IconButton(icon: const Icon(Icons.logout), onPressed: widget.onLogout),
        ],
      ),
      body: IndexedStack(
        index: _tabIndex,
        children: [
          RefreshIndicator(
            onRefresh: _bootstrapData,
            child: ListView(
              padding: const EdgeInsets.all(16),
              children: [
                TextField(
                  decoration: InputDecoration(
                    hintText: 'Search stores or products...',
                    prefixIcon: const Icon(Icons.search),
                    border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
                  ),
                  onSubmitted: (val) async {
                    _searchQuery = val.trim();
                    await _loadStoresAndProducts();
                  },
                ),
                const SizedBox(height: 16),
                const Text('Nearby Stores', style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold)),
                const SizedBox(height: 8),
                ..._stores.map(
                  (s) => Card(
                    child: ListTile(
                      title: Text(s['name'] ?? ''),
                      subtitle: Text(
                        '${s['address_line']} • ${s['distance_km']} km • Prep ~${s['prep_time_minutes']}m',
                      ),
                      trailing: Chip(
                        label: Text(s['is_open'] == true ? 'OPEN' : 'CLOSED'),
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                const Text('Available Products', style: TextStyle(fontSize: 18, fontWeight: FontWeight.bold)),
                const SizedBox(height: 8),
                ..._products.map(
                  (p) => Card(
                    child: ListTile(
                      title: Text(p['name'] ?? ''),
                      subtitle: Text('${p['store_name']} • ₹${p['discount_price'] ?? p['price']}'),
                      trailing: ElevatedButton(
                        onPressed: () => _addToCart(p['id']),
                        child: const Text('Add'),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          ListView(
            padding: const EdgeInsets.all(16),
            children: [
              const Text('Your Cart', style: TextStyle(fontSize: 20, fontWeight: FontWeight.bold)),
              const SizedBox(height: 12),
              if (cartItems.isEmpty)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 40),
                  child: Center(child: Text('Your shopping cart is empty')),
                )
              else ...[
                ...cartItems.map(
                  (item) => ListTile(
                    title: Text(item['name']),
                    subtitle: Text('Qty: ${item['quantity']} × ₹${item['effective_price']}'),
                    trailing: Text('₹${item['line_total']}'),
                  ),
                ),
                const Divider(),
                DropdownButtonFormField<String>(
                  value: _selectedPaymentMethod,
                  decoration: const InputDecoration(labelText: 'Payment Method'),
                  items: const [
                    DropdownMenuItem(value: 'COD', child: Text('Cash on Delivery (COD)')),
                    DropdownMenuItem(value: 'RAZORPAY', child: Text('Razorpay (UPI / Card / NetBanking)')),
                    DropdownMenuItem(value: 'CASHFREE', child: Text('Cashfree Gateway')),
                  ],
                  onChanged: (v) {
                    if (v != null) setState(() => _selectedPaymentMethod = v);
                  },
                ),
                const SizedBox(height: 16),
                Text(
                  'Subtotal: ₹${_cart['subtotal']}',
                  style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold),
                ),
                const SizedBox(height: 12),
                ElevatedButton(
                  onPressed: _placeOrder,
                  style: ElevatedButton.styleFrom(padding: const EdgeInsets.symmetric(vertical: 14)),
                  child: const Text('Place Order'),
                ),
              ],
            ],
          ),
          RefreshIndicator(
            onRefresh: _loadOrders,
            child: ListView.builder(
              padding: const EdgeInsets.all(16),
              itemCount: _orders.length,
              itemBuilder: (ctx, i) {
                final ord = _orders[i];
                final status = ord['status'] as String;
                final canCancel = ['PENDING_PAYMENT', 'PLACED', 'MERCHANT_ACCEPTED'].contains(status);
                return Card(
                  child: ListTile(
                    title: Text('${ord['order_number']} • $status'),
                    subtitle: Text('${ord['store_name']} • Total ₹${ord['total_amount']}'),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (canCancel)
                          TextButton(
                            onPressed: () => _cancelOrder(ord['id']),
                            child: const Text('Cancel', style: TextStyle(color: Colors.red)),
                          ),
                        IconButton(
                          icon: const Icon(Icons.map),
                          onPressed: () => Navigator.push(
                            context,
                            MaterialPageRoute(builder: (_) => LiveOrderTrackingScreen(order: ord)),
                          ),
                        ),
                      ],
                    ),
                  ),
                );
              },
            ),
          ),
        ],
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _tabIndex,
        onDestinationSelected: (idx) => setState(() => _tabIndex = idx),
        destinations: [
          const NavigationDestination(icon: Icon(Icons.storefront), label: 'Explore'),
          NavigationDestination(
            icon: Badge(label: Text('${cartItems.length}'), child: const Icon(Icons.shopping_cart)),
            label: 'Cart',
          ),
          const NavigationDestination(icon: Icon(Icons.receipt_long), label: 'Orders'),
        ],
      ),
    );
  }
}
