import 'dart:async';

import 'package:http/http.dart' as http;

/// Wraps an [http.Client] to automatically retry once on HTTP 401 by
/// refreshing the access token through [onRefresh].
///
/// Multiple concurrent 401 responses share a single refresh because [onRefresh]
/// is expected to be single-flight (e.g. [AuthNotifier.silentRefresh]).
///
/// If the refresh fails or returns null, the original 401 response is returned
/// so the caller can handle session expiry. The request is retried at most once
/// — a second 401 is returned as-is.
///
/// Request bodies (including multipart uploads) are buffered before the first
/// send so they can be re-sent after a token refresh without re-consuming
/// file streams. A fresh request is created for each send because package:http
/// requests can only be finalized once.
class RefreshingHttpClient extends http.BaseClient {
  final http.Client _inner;
  final Future<String?> Function() _onRefresh;

  RefreshingHttpClient({
    required http.Client inner,
    required Future<String?> Function() onRefresh,
  }) : _inner = inner,
       _onRefresh = onRefresh;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final bodyBytes = request is http.Request
        ? request.bodyBytes
        : await request.finalize().toBytes();
    final response = await _inner.send(_copy(request, bodyBytes));

    if (response.statusCode != 401 ||
        request.url.path.endsWith('/auth/refresh-token')) {
      return response;
    }

    String? refreshedToken;
    try {
      refreshedToken = await _onRefresh();
    } catch (_) {
      return response;
    }
    if (refreshedToken == null) return response;

    await _drain(response);
    final retry = _copy(request, bodyBytes);
    retry.headers['Authorization'] = 'Bearer $refreshedToken';
    return _inner.send(retry);
  }

  http.Request _copy(http.BaseRequest original, List<int> bodyBytes) {
    final req = http.Request(original.method, original.url);
    req.bodyBytes = bodyBytes;
    req.headers.addAll(original.headers);
    req.followRedirects = original.followRedirects;
    req.maxRedirects = original.maxRedirects;
    req.persistentConnection = original.persistentConnection;
    return req;
  }

  Future<void> _drain(http.StreamedResponse response) async {
    try {
      await response.stream.drain<void>();
    } catch (_) {}
  }
}
