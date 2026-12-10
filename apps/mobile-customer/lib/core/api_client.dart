import 'dart:convert';
import 'package:dio/dio.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:socket_io_client/socket_io_client.dart' as io;

class ApiClient {
  static const String baseUrl = String.fromEnvironment(
    'API_BASE_URL',
    defaultValue: 'http://10.0.2.2/api/v1', // Android emulator -> localhost NGINX
  );
  static const String wsUrl = String.fromEnvironment(
    'WS_BASE_URL',
    defaultValue: 'http://10.0.2.2',
  );

  static final ApiClient _instance = ApiClient._internal();
  factory ApiClient() => _instance;

  final FlutterSecureStorage _storage = const FlutterSecureStorage();
  late final Dio dio;

  ApiClient._internal() {
    dio = Dio(
      BaseOptions(
        baseUrl: baseUrl,
        connectTimeout: const Duration(seconds: 12),
        receiveTimeout: const Duration(seconds: 15),
        headers: {'Content-Type': 'application/json'},
      ),
    );

    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) async {
          final token = await _storage.read(key: 'accessToken');
          if (token != null && token.isNotEmpty) {
            options.headers['Authorization'] = 'Bearer $token';
          }
          handler.next(options);
        },
        onError: (DioException error, handler) async {
          final req = error.requestOptions;
          if (error.response?.statusCode == 401 && req.extra['retried'] != true) {
            req.extra['retried'] = true;
            final refreshed = await _tryRefreshToken();
            if (refreshed) {
              final newToken = await _storage.read(key: 'accessToken');
              req.headers['Authorization'] = 'Bearer $newToken';
              final retryRes = await dio.fetch(req);
              return handler.resolve(retryRes);
            }
          }
          handler.next(error);
        },
      ),
    );
  }

  Future<bool> _tryRefreshToken() async {
    try {
      final refreshToken = await _storage.read(key: 'refreshToken');
      if (refreshToken == null) return false;

      final res = await Dio(BaseOptions(baseUrl: baseUrl)).post(
        '/auth/refresh',
        data: {'refreshToken': refreshToken},
      );
      await saveSession(
        accessToken: res.data['accessToken'],
        refreshToken: res.data['refreshToken'],
        userJson: await _storage.read(key: 'userJson'),
      );
      return true;
    } catch (_) {
      await clearSession();
      return false;
    }
  }

  Future<void> saveSession({
    required String accessToken,
    required String refreshToken,
    String? userJson,
  }) async {
    await _storage.write(key: 'accessToken', value: accessToken);
    await _storage.write(key: 'refreshToken', value: refreshToken);
    if (userJson != null) {
      await _storage.write(key: 'userJson', value: userJson);
    }
  }

  Future<Map<String, dynamic>?> getSavedUser() async {
    final raw = await _storage.read(key: 'userJson');
    if (raw == null) return null;
    return jsonDecode(raw) as Map<String, dynamic>;
  }

  Future<String?> getAccessToken() => _storage.read(key: 'accessToken');

  Future<void> clearSession() async {
    await _storage.deleteAll();
  }

  Future<io.Socket?> connectRealtimeSocket() async {
    final token = await _storage.read(key: 'accessToken');
    if (token == null) return null;

    final socket = io.io(
      '$wsUrl/realtime',
      io.OptionBuilder()
          .setTransports(['websocket'])
          .setAuth({'token': token})
          .enableReconnection()
          .setReconnectionDelay(1500)
          .build(),
    );
    socket.connect();
    return socket;
  }
}
