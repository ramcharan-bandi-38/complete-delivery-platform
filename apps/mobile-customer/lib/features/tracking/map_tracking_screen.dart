import 'package:flutter/material.dart';
import 'package:google_maps_flutter/google_maps_flutter.dart';
import 'package:geolocator/geolocator.dart';
import 'package:socket_io_client/socket_io_client.dart' as io;
import '../../core/api_client.dart';

class AddressPickerScreen extends StatefulWidget {
  final Function(Map<String, dynamic> createdAddress) onAddressSaved;
  const AddressPickerScreen({super.key, required this.onAddressSaved});

  @override
  State<AddressPickerScreen> createState() => _AddressPickerScreenState();
}

class _AddressPickerScreenState extends State<AddressPickerScreen> {
  LatLng _selectedLatLng = const LatLng(17.4435, 78.3772);
  GoogleMapController? _mapCtrl;
  String _resolvedAddress = 'Tap map or move pin to select location';
  String _city = 'Hyderabad';
  String _state = 'Telangana';
  String _postalCode = '500081';

  final _labelCtrl = TextEditingController(text: 'Home');
  final _nameCtrl = TextEditingController();
  final _phoneCtrl = TextEditingController(text: '+91');
  final _streetCtrl = TextEditingController();
  final _landmarkCtrl = TextEditingController();
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _detectCurrentLocation();
  }

  Future<void> _detectCurrentLocation() async {
    try {
      final perm = await Geolocator.checkPermission();
      if (perm == LocationPermission.denied) {
        await Geolocator.requestPermission();
      }
      final pos = await Geolocator.getCurrentPosition(
        desiredAccuracy: LocationAccuracy.high,
      );
      final target = LatLng(pos.latitude, pos.longitude);
      setState(() => _selectedLatLng = target);
      _mapCtrl?.animateCamera(CameraUpdate.newLatLngZoom(target, 15));
      await _reverseGeocode(target);
    } catch (_) {
      await _reverseGeocode(_selectedLatLng);
    }
  }

  Future<void> _reverseGeocode(LatLng pos) async {
    try {
      final res = await ApiClient().dio.get('/locations/reverse-geocode', queryParameters: {
        'lat': pos.latitude,
        'lng': pos.longitude,
      });
      setState(() {
        _resolvedAddress = res.data['formattedAddress'] ?? '${pos.latitude}, ${pos.longitude}';
        _city = res.data['city'] ?? 'Hyderabad';
        _state = res.data['state'] ?? 'Telangana';
        _postalCode = res.data['postalCode'] ?? '500081';
        if (_streetCtrl.text.isEmpty) {
          _streetCtrl.text = _resolvedAddress;
        }
      });
    } catch (_) {}
  }

  Future<void> _saveAddress() async {
    if (_nameCtrl.text.trim().isEmpty || _streetCtrl.text.trim().isEmpty) return;
    setState(() => _saving = true);
    try {
      final res = await ApiClient().dio.post('/locations/addresses', data: {
        'label': _labelCtrl.text.trim(),
        'recipientName': _nameCtrl.text.trim(),
        'recipientPhone': _phoneCtrl.text.trim(),
        'streetAddress': _streetCtrl.text.trim(),
        'landmark': _landmarkCtrl.text.trim(),
        'city': _city,
        'state': _state,
        'postalCode': _postalCode,
        'latitude': _selectedLatLng.latitude,
        'longitude': _selectedLatLng.longitude,
        'isDefault': true,
      });
      widget.onAddressSaved(res.data);
      if (mounted) Navigator.pop(context);
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Select Delivery Location'),
        actions: [
          IconButton(
            icon: const Icon(Icons.my_location),
            onPressed: _detectCurrentLocation,
          ),
        ],
      ),
      body: Column(
        children: [
          Expanded(
            flex: 5,
            child: GoogleMap(
              initialCameraPosition: CameraPosition(target: _selectedLatLng, zoom: 15),
              myLocationEnabled: true,
              myLocationButtonEnabled: false,
              onMapCreated: (c) => _mapCtrl = c,
              onTap: (pos) async {
                setState(() => _selectedLatLng = pos);
                await _reverseGeocode(pos);
              },
              markers: {
                Marker(
                  markerId: const MarkerId('selected_pin'),
                  position: _selectedLatLng,
                  draggable: true,
                  onDragEnd: (pos) async {
                    setState(() => _selectedLatLng = pos);
                    await _reverseGeocode(pos);
                  },
                ),
              },
            ),
          ),
          Expanded(
            flex: 6,
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Text(_resolvedAddress, style: const TextStyle(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _labelCtrl,
                    decoration: const InputDecoration(labelText: 'Label (Home / Work)'),
                  ),
                  TextField(
                    controller: _nameCtrl,
                    decoration: const InputDecoration(labelText: 'Recipient Name'),
                  ),
                  TextField(
                    controller: _phoneCtrl,
                    keyboardType: TextInputType.phone,
                    decoration: const InputDecoration(labelText: 'Recipient Phone'),
                  ),
                  TextField(
                    controller: _streetCtrl,
                    decoration: const InputDecoration(labelText: 'House / Flat / Street Address'),
                  ),
                  TextField(
                    controller: _landmarkCtrl,
                    decoration: const InputDecoration(labelText: 'Landmark (Optional)'),
                  ),
                  const SizedBox(height: 16),
                  ElevatedButton(
                    onPressed: _saving ? null : _saveAddress,
                    child: Text(_saving ? 'Saving...' : 'Save Delivery Address'),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class LiveOrderTrackingScreen extends StatefulWidget {
  final Map<String, dynamic> order;
  const LiveOrderTrackingScreen({super.key, required this.order});

  @override
  State<LiveOrderTrackingScreen> createState() => _LiveOrderTrackingScreenState();
}

class _LiveOrderTrackingScreenState extends State<LiveOrderTrackingScreen> {
  io.Socket? _socket;
  GoogleMapController? _mapController;
  late String _status;
  LatLng? _driverPos;
  int _etaMinutes = 25;

  @override
  void initState() {
    super.initState();
    _status = widget.order['status'] ?? 'PLACED';
    _initRealtime();
  }

  Future<void> _initRealtime() async {
    final snap = widget.order['delivery_snapshot'] as Map<String, dynamic>? ?? {};
    final dropLat = (snap['lat'] as num?)?.toDouble() ?? 17.4435;
    final dropLng = (snap['lng'] as num?)?.toDouble() ?? 78.3772;

    try {
      final routeRes = await ApiClient().dio.get('/locations/route', queryParameters: {
        'originLat': dropLat - 0.015,
        'originLng': dropLng - 0.015,
        'destLat': dropLat,
        'destLng': dropLng,
      });
      final secs = (routeRes.data['durationSeconds'] as num?)?.toInt() ?? 1200;
      if (mounted) setState(() => _etaMinutes = (secs / 60).ceil());
    } catch (_) {}

    _socket = await ApiClient().connectRealtimeSocket();
    _socket?.onConnect((_) {
      _socket?.emit('order:subscribe', {'orderId': widget.order['id']});
    });

    _socket?.on('order:status', (data) {
      if (mounted && data['orderId'] == widget.order['id']) {
        setState(() => _status = data['status']);
      }
    });

    _socket?.on('driver:location', (data) {
      if (mounted && data['orderId'] == widget.order['id']) {
        final nextPos = LatLng(
          (data['lat'] as num).toDouble(),
          (data['lng'] as num).toDouble(),
        );
        setState(() => _driverPos = nextPos);
        _mapController?.animateCamera(CameraUpdate.newLatLng(nextPos));
      }
    });
  }

  @override
  void dispose() {
    _socket?.disconnect();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final snap = widget.order['delivery_snapshot'] as Map<String, dynamic>? ?? {};
    final dropLatLng = LatLng(
      (snap['lat'] as num?)?.toDouble() ?? 17.4435,
      (snap['lng'] as num?)?.toDouble() ?? 78.3772,
    );

    final markers = <Marker>{
      Marker(
        markerId: const MarkerId('drop_location'),
        position: dropLatLng,
        infoWindow: const InfoWindow(title: 'Delivery Destination'),
      ),
      if (_driverPos != null)
        Marker(
          markerId: const MarkerId('live_driver'),
          position: _driverPos!,
          icon: BitmapDescriptor.defaultMarkerWithHue(BitmapDescriptor.hueAzure),
          infoWindow: const InfoWindow(title: 'Delivery Partner'),
        ),
    };

    return Scaffold(
      appBar: AppBar(title: Text('Track ${widget.order['order_number'] ?? 'Order'}')),
      body: Column(
        children: [
          Expanded(
            child: GoogleMap(
              initialCameraPosition: CameraPosition(target: dropLatLng, zoom: 14),
              onMapCreated: (c) => _mapController = c,
              markers: markers,
              polylines: {
                if (_driverPos != null)
                  Polyline(
                    polylineId: const PolylineId('active_route'),
                    points: [_driverPos!, dropLatLng],
                    color: Colors.indigo,
                    width: 5,
                  ),
              },
            ),
          ),
          Container(
            padding: const EdgeInsets.all(20),
            decoration: const BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Text(
                      'Status: $_status',
                      style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 16),
                    ),
                    Chip(label: Text('ETA ~$_etaMinutes mins')),
                  ],
                ),
                const SizedBox(height: 8),
                Text('Total Paid: ₹${widget.order['total_amount']} (${widget.order['payment_method']})'),
                Text(
                  _driverPos != null
                      ? 'Live GPS: ${_driverPos!.latitude.toStringAsFixed(5)}, ${_driverPos!.longitude.toStringAsFixed(5)}'
                      : 'Waiting for live driver GPS telemetry...',
                  style: const TextStyle(color: Colors.black54, fontSize: 12),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
