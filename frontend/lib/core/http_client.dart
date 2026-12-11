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
    final headers = Map<String, String>.from(request.headers);

    final response = await _inner.send(
      _cloneRequest(request, headers, bodyBytes),
    );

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

    try {
      return await _inner.send(
        _cloneRequest(
          request,
          headers,
          bodyBytes,
          authorization: 'Bearer $refreshedToken',
        ),
      );
    } catch (_) {
      return response;
    }
  }

  http.BaseRequest _cloneRequest(
    http.BaseRequest original,
    Map<String, String> headers,
    List<int> bodyBytes, {
    String? authorization,
  }) {
    final clone = http.StreamedRequest(original.method, original.url)
      ..contentLength = bodyBytes.length
      ..followRedirects = original.followRedirects
      ..maxRedirects = original.maxRedirects
      ..persistentConnection = original.persistentConnection;
    clone.headers.addAll(headers);
    if (authorization != null) {
      clone.headers['Authorization'] = authorization;
    }
    clone.sink.add(bodyBytes);
    unawaited(clone.sink.close());
    return clone;
  }
}
