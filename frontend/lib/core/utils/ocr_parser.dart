import 'package:flutter/foundation.dart';

import 'dart:math' as Math;
import 'package:google_mlkit_text_recognition/google_mlkit_text_recognition.dart';

class ExtractedTransaction {
  final String referenceId;
  final double? amount;
  final String? provider; // Telebirr, CBE
  final DateTime? dateTime;
  final String?
  suffix; // For FT references (8 digits for CBE, 5 digits for Abyssinia

  ExtractedTransaction({
    required this.referenceId,
    this.amount,
    this.provider,
    this.dateTime,
    this.suffix,
  });
}

class OcrParser {
  /// Masked form of a transaction reference for diagnostics: shows the
  /// reference style (FT/TB/DEL/other) and length, never the full value.
  static String maskReference(String? reference) {
    if (reference == null || reference.isEmpty) return 'null';
    final style =
        RegExp(r'^[A-Z]{2,3}').firstMatch(reference)?.group(0) ?? 'REF';
    return '$style-****(${reference.length} chars)';
  }

  static final List<String> providers = [
    'Telebirr',
    'CBE',
  ];

  static ExtractedTransaction? extractTransaction(
    RecognizedText recognizedText,
  ) {
    final allText = recognizedText.text;
    debugPrint('[OcrParser] Full text extracted: ${allText.length} chars');

    // Extract reference ID and suffix
    Map<String, String?>? referenceAndSuffix = _extractReferenceAndSuffix(
      recognizedText,
    );

    // If V1 didn't find FT reference with suffix, try V2 with multi-line search
    if (referenceAndSuffix != null &&
        referenceAndSuffix['referenceId']?.startsWith('FT') == true &&
        referenceAndSuffix['suffix'] == null) {
      final v2Result = _extractReferenceAndSuffixV2(recognizedText);
      final currentRef = referenceAndSuffix['referenceId'] ?? '';
      final v2Ref = v2Result?['referenceId'] ?? '';
      // Never replace a complete/reconstructed FT reference with a shorter
      // partial candidate. V2 may surface a numeric suffix, but it must not
      // discard an alphanumeric continuation that V1 already rebuilt.
      if (v2Result != null &&
          v2Result['suffix'] != null &&
          v2Ref.length >= currentRef.length) {
        debugPrint('[OcrParser] V2 found suffix');
        referenceAndSuffix = v2Result;
      }
    }

    final referenceId = referenceAndSuffix?['referenceId'];
    final suffix = referenceAndSuffix?['suffix'];
    if (referenceId == null) {
      return null;
    }

    final amount = _extractAmount(recognizedText);
    final provider = _extractProvider(recognizedText);
    final dateTime = _extractDateTime(recognizedText);

    return ExtractedTransaction(
      referenceId: referenceId,
      amount: amount,
      provider: provider,
      dateTime: dateTime,
      suffix: suffix,
    );
  }

  static Map<String, String?>? _extractReferenceAndSuffix(RecognizedText text) {
    final allText = text.text;
    debugPrint(
      '[_extractReferenceAndSuffix] Starting extraction from ${text.blocks.length} blocks',
    );

    // First try FT pattern: FT + digits + suffix (optional)
    final ftMatch = RegExp(
      r'(FT[0-9A-Z]+)\s*\/?\s*([0-9]{5,8})?',
      caseSensitive: false,
    ).firstMatch(allText);
    if (ftMatch != null) {
      final ref = _reconstructFtReference(allText, ftMatch);
      final suffix = ftMatch.group(2);
      debugPrint(
        '[_extractReferenceAndSuffix] Found FT reference: '
        '${maskReference(ref)}',
      );
      return {'referenceId': ref, 'suffix': suffix};
    }

    // Common reference patterns (alphanumeric, may contain dots/hyphens —
    // Telebirr references like "TB251115.1234.A123456" use dot separators)
    final patterns = [
      RegExp(r'TRX[-\s]?[0-9A-Fa-f]{8,32}'),
      RegExp(r'Ref(?:erence)?[#:\s]+([A-Za-z0-9.\-]+)', caseSensitive: false),
      RegExp(
        r'Transaction\s*(?:No\.?|ID|#|Number)?[#:\s]+([A-Za-z0-9.\-]+)',
        caseSensitive: false,
      ),
      RegExp(r'ID[#:\s]+([A-Za-z0-9.\-]+)', caseSensitive: false),
      RegExp(r'([0-9A-Fa-f]{8,20})'),
    ];

    for (final pattern in patterns) {
      final match = pattern.firstMatch(allText);
      if (match != null) {
        final ref = match.groupCount > 0
            ? (match.group(1) ?? match.group(0)!)
            : match.group(0)!;
        final cleanRef = ref
            .replaceAll(RegExp(r'[^A-Za-z0-9.\-]'), '')
            .replaceAll(RegExp(r'[.\-]+$'), '')
            .trim();
        if (_isLikelyReference(cleanRef)) {
          return {'referenceId': cleanRef, 'suffix': null};
        }
      }
    }

    // Label-aware token scan (see extractLabeledReference): ML Kit reorders
    // receipt lines, so the value can land several tokens after its label
    // with amount/currency/QR tokens in between.
    final labeled = extractLabeledReference(allText);
    if (labeled != null) {
      debugPrint('[_extractReferenceAndSuffix] Labeled token scan found reference');
      return {'referenceId': labeled, 'suffix': null};
    }

    // Fallback: look for long numbers in individual blocks
    for (final block in text.blocks) {
      for (final line in block.lines) {
        final lineText = line.text;
        final numMatch = RegExp(r'\d{8,}').firstMatch(lineText);
        if (numMatch != null) {
          return {'referenceId': numMatch.group(0)!, 'suffix': null};
        }
      }
    }

    return null;
  }

  /// Rebuild an FT reference that OCR split across adjacent tokens/lines.
  ///
  /// OCR sometimes wraps a single reference token, producing e.g.
  /// "FT26354" + "X21ZZ". The V1 pattern `(FT[0-9A-Z]+)` stops at the first
  /// whitespace, so it would return only "FT26354". This reconstructs the full
  /// reference by appending the immediately adjacent continuation token(s),
  /// but only when ALL of the following hold:
  ///  - the contiguous run is "FT" followed by digits only (no embedded
  ///    letters), i.e. it is plausibly incomplete rather than a complete
  ///    reference such as "FT25115A1234"; and
  ///  - a numeric suffix was NOT already captured by the V1 pattern (the ref
  ///    is then already resolved as ref + suffix); and
  ///  - each continuation token is immediately adjacent (only whitespace
  ///    separates it), purely alphanumeric, bounded in length, and contains
  ///    at least one letter and one digit — so amounts, dates, times and
  ///    label words are rejected; and
  ///  - the combined result still validates as an FT reference.
  ///
  /// At most [maxContinuations] consecutive tokens are joined, so unrelated
  /// receipt text further away is never searched for. If anything is
  /// ambiguous the original partial candidate is returned unchanged.
  static String _reconstructFtReference(String allText, Match ftMatch) {
    final base = (ftMatch.group(1) ?? '').toUpperCase();
    // A numeric suffix was captured by the V1 pattern: the reference is
    // already resolved as-is (ref + suffix), do not rebuild it.
    if (ftMatch.group(2) != null) return base;
    // Only reconstruct when the contiguous run is "FT" + digits. A run with
    // embedded letters (e.g. FT25115A1234) is treated as complete.
    if (!RegExp(r'^FT[0-9]+$').hasMatch(base)) return base;

    var i = ftMatch.start + ftMatch.group(1)!.length; // just past the FT run
    final length = allText.length;
    var result = base;
    const maxContinuations = 3;
    for (var joined = 0; joined < maxContinuations; joined++) {
      // Skip whitespace (spaces, tabs, newlines, CRLF) between tokens.
      while (i < length) {
        final c = allText[i];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
          i++;
        } else {
          break;
        }
      }
      if (i >= length) break;
      // Read the immediately adjacent token (no intervening content).
      final tokenStart = i;
      while (i < length) {
        final c = allText[i];
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') break;
        i++;
      }
      final token = allText.substring(tokenStart, i);
      if (!_isFtContinuation(token)) break;
      result += token.toUpperCase();
    }
    // Validate the combined candidate; otherwise keep the original.
    return _isValidFtReference(result) ? result : base;
  }

  /// A continuation token is a bare alphanumeric token (no separators/labels)
  /// of sensible length that contains both a letter and a digit. Purely
  /// numeric tokens (amounts/suffixes) and purely alphabetic labels are
  /// rejected, which prevents appending unrelated receipt fields.
  static bool _isFtContinuation(String token) {
    if (token.length < 2 || token.length > 12) return false;
    if (!RegExp(r'^[A-Za-z0-9]+$').hasMatch(token)) return false;
    final hasLetter = RegExp(r'[A-Za-z]').hasMatch(token);
    final hasDigit = RegExp(r'[0-9]').hasMatch(token);
    return hasLetter && hasDigit;
  }

  /// FT references are "FT" followed by alphanumerics. The combined candidate
  /// must remain a valid FT reference (no separators, not absurdly short/long).
  static bool _isValidFtReference(String reference) {
    if (reference.length < 6 || reference.length > 40) return false;
    return RegExp(r'^FT[0-9A-Z]+$').hasMatch(reference);
  }

  /// Scan tokens forward from a reference label ("Transaction Number:",
  /// "Ref:", "ID:" etc.) and return the first token shaped like a real
  /// transaction reference. Amount tokens ("-2.00"), currency markers
  /// ("(ETB)"), dates ("2026/10/31", "23:02:24") and plain words
  /// ("Transfer", "Ibrahi") are all rejected by the shape rules.
  static String? extractLabeledReference(String allText) {
    final tokens = allText.split(RegExp(r'\s+'));
    final labelWords = {'no', 'number', 'id', 'ref', 'reference'};
    for (var i = 0; i < tokens.length; i++) {
      final sanitized = tokens[i].toLowerCase().replaceAll(
        RegExp(r'[^a-z#]'),
        '',
      );
      final prev = i > 0
          ? tokens[i - 1].toLowerCase().replaceAll(RegExp(r'[^a-z]'), '')
          : '';
      final isLabel =
          (labelWords.contains(sanitized) && prev == 'transaction') ||
          sanitized == 'transactionnumber' ||
          sanitized == 'transactionno' ||
          sanitized == 'transactionid' ||
          (labelWords.contains(sanitized) && sanitized.startsWith('ref'));
      if (!isLabel) continue;
      final limit = (i + 20).clamp(0, tokens.length);
      for (var j = i + 1; j < limit; j++) {
        final candidate = tokens[j]
            .replaceAll(RegExp(r'^[^A-Za-z0-9.\-]+|[^A-Za-z0-9.\-]+$'), '')
            .replaceAll(RegExp(r'[.\-]+$'), '');
        if (!_isLikelyReference(candidate)) continue;
        return candidate;
      }
    }
    return null;
  }

  /// Returns true if [candidate] looks like a transaction reference rather
  /// than a date, time, amount, or plain word.
  ///
  /// References must contain both letters and digits or be a long numeric
  /// transaction ID. Plain words, dates, times, and decimal amounts are
  /// rejected.
  static bool _isLikelyReference(String candidate) {
    if (candidate.length < 6 || candidate.length > 32) return false;
    if (!RegExp(r'^[A-Za-z0-9.\-]+$').hasMatch(candidate)) return false;
    final hasLetters = candidate.contains(RegExp(r'[A-Za-z]'));
    final hasDigits = candidate.contains(RegExp(r'[0-9]'));
    final isLongNumericReference =
        !hasLetters && RegExp(r'^\d{8,20}$').hasMatch(candidate);
    if (!(hasLetters && hasDigits) && !isLongNumericReference) return false;

    // Reject date-like tokens: DD/MM/YYYY, DD-MM-YYYY, YYYY/MM/DD, etc.
    if (RegExp(
      r'^\d{1,2}[/\-]\d{1,2}[/\-]\d{2,4}$',
    ).hasMatch(candidate)) {
      return false;
    }

    // Reject time-like tokens: HH:mm, HH:mm:ss
    if (RegExp(r'^\d{1,2}:\d{2}(:\d{2})?$').hasMatch(candidate)) {
      return false;
    }

    // Reject decimal amounts like 500.00 or 1,200.00 (no letters, but the
    // letter check above already excludes these; kept for clarity).
    if (RegExp(r'^\d{1,3}(,\d{3})*(\.\d{1,2})?$').hasMatch(candidate)) {
      return false;
    }
    if (RegExp(r'^\d+(\.\d{1,2})$').hasMatch(candidate)) return false;

    return true;
  }

  static Map<String, String?>? _extractReferenceAndSuffixV2(
    RecognizedText text,
  ) {
    final allText = text.text;

    // Collect all lines with their block context
    final allLines = <(TextBlock, TextLine)>[];
    for (final block in text.blocks) {
      debugPrint(
        '[_extractReferenceAndSuffixV2] Block with ${block.lines.length} lines',
      );
      for (final line in block.lines) {
        allLines.add((block, line));
      }
    }

    // Step 1: Try FT pattern with multi-line suffix search
    for (int i = 0; i < allLines.length; i++) {
      final (block, line) = allLines[i];
      final lineText = line.text;

      // Check for FT reference on this line
      final ftMatch = RegExp(
        r'(FT[0-9A-Z]+)',
        caseSensitive: false,
      ).firstMatch(lineText);
      if (ftMatch != null) {
        final ref = ftMatch.group(1)?.toUpperCase();
        debugPrint('[_extractReferenceAndSuffixV2] Found FT reference');

        // Step 1a: Check same line for suffix (with separator)
        final sameLineSuffix = RegExp(
          r'(?:FT[0-9A-Z]+)\s*[\/\-:]?\s*([0-9]{5,8})',
          caseSensitive: false,
        ).firstMatch(lineText);
        if (sameLineSuffix != null) {
          final suffix = sameLineSuffix.group(1);
          debugPrint('[_extractReferenceAndSuffixV2] Found suffix on same line');
          return {'referenceId': ref, 'suffix': suffix};
        }

        // Step 1b: Check next 2 lines for suffix
        for (int j = i + 1; j < Math.min(i + 3, allLines.length); j++) {
          final nextLineText = allLines[j].$2.text;
          // Check for labeled suffix
          final labeledSuffix = RegExp(
            r'^(?:Suffix|Sfx|Code|Ref)?[\s\/\-:\|]*([0-9]{5,8})$',
          ).firstMatch(nextLineText.trim());
          if (labeledSuffix != null) {
            final suffix = labeledSuffix.group(1);
            debugPrint(
              '[_extractReferenceAndSuffixV2] Found labeled suffix on line $j',
            );
            return {'referenceId': ref, 'suffix': suffix};
          }

          // Check for standalone 5-8 digit number
          final standaloneSuffix = RegExp(
            r'^\s*([0-9]{5,8})\s*$',
          ).firstMatch(nextLineText);
          if (standaloneSuffix != null) {
            final suffix = standaloneSuffix.group(1);
            debugPrint(
              '[_extractReferenceAndSuffixV2] Found standalone suffix on line $j',
            );
            return {'referenceId': ref, 'suffix': suffix};
          }
        }

        // Step 1c: Global fallback - scan all lines for any 5-8 digit number
        debugPrint(
          '[_extractReferenceAndSuffixV2] No suffix found nearby, scanning entire document...',
        );
        for (int k = 0; k < allLines.length; k++) {
          if (k == i) continue; // Skip the line with FT reference
          final globalLineText = allLines[k].$2.text;
          final globalSuffix = RegExp(
            r'\b([0-9]{5,8})\b',
          ).firstMatch(globalLineText);
          if (globalSuffix != null) {
            final suffix = globalSuffix.group(1);
            debugPrint(
              '[_extractReferenceAndSuffixV2] Found global fallback suffix on line $k',
            );
            return {'referenceId': ref, 'suffix': suffix};
          }
        }

        // Found FT reference but no suffix
        debugPrint(
          '[_extractReferenceAndSuffixV2] Found FT reference but no suffix anywhere',
        );
        return {'referenceId': ref, 'suffix': null};
      }
    }

    // Step 2: Try other reference patterns (same as before)
    final patterns = [
      RegExp(r'TRX[-\s]?[0-9A-Fa-f]{8,32}'),
      RegExp(r'Ref(?:erence)?[#:\s]+([A-Za-z0-9.\-]+)', caseSensitive: false),
      RegExp(
        r'Transaction\s*(?:No\.?|ID|#|Number)?[#:\s]+([A-Za-z0-9.\-]+)',
        caseSensitive: false,
      ),
      RegExp(r'ID[#:\s]+([A-Za-z0-9.\-]+)', caseSensitive: false),
      RegExp(r'([0-9A-Fa-f]{8,20})'),
    ];

    for (final pattern in patterns) {
      final match = pattern.firstMatch(allText);
      if (match != null) {
        final ref = match.groupCount > 0
            ? (match.group(1) ?? match.group(0)!)
            : match.group(0)!;
        final cleanRef = ref
            .replaceAll(RegExp(r'[^A-Za-z0-9.\-]'), '')
            .replaceAll(RegExp(r'[.\-]+$'), '')
            .trim();
        if (cleanRef.length >= 6) {
          return {'referenceId': cleanRef, 'suffix': null};
        }
      }
    }

    // Fallback: look for long numbers in individual blocks
    for (final block in text.blocks) {
      for (final line in block.lines) {
        final lineText = line.text;
        final numMatch = RegExp(r'\d{8,}').firstMatch(lineText);
        if (numMatch != null) {
          return {'referenceId': numMatch.group(0)!, 'suffix': null};
        }
      }
    }

    return null;
  }

  static double? _extractAmount(RecognizedText text) {
    // First pass: look for amounts with context clues first (highest priority)
    final contextPatterns = [
      // Pattern 1: Amount preceded by keyword like "Total", "Amount", "Paid", etc.
      RegExp(
        r'(?:Total|Amount|Paid|Payment|Debited|Sent|Received)\s*:?\s*(?:ETB|Br|Birr|₹|\$|€)?\s*([0-9]{1,3}(?:[,.][0-9]{3})*(?:[,.][0-9]{1,2})?)',
        caseSensitive: false,
      ),
      // Pattern 2: Currency symbol followed by amount
      RegExp(
        r'(?:ETB|Br|Birr|₹|\$|€)\s*([0-9]{1,3}(?:[,.][0-9]{3})*(?:[,.][0-9]{1,2})?)',
        caseSensitive: false,
      ),
      // Pattern 3: Amount followed by currency symbol
      RegExp(
        r'([0-9]{1,3}(?:[,.][0-9]{3})*(?:[,.][0-9]{1,2})?)\s*(?:ETB|Br|Birr|₹|\$|€)',
        caseSensitive: false,
      ),
    ];

    // Second pass: more flexible patterns (fallback)
    final fallbackPatterns = [
      RegExp(
        r'([0-9]{1,3}(?:[,.][0-9]{3})*(?:[,.][0-9]{1,2})?)',
        caseSensitive: false,
      ),
    ];

    double? bestAmount;
    bool foundWithContext = false;

    // Try context patterns first
    for (final block in text.blocks) {
      for (final line in block.lines) {
        final lineText = line.text;
        for (final pattern in contextPatterns) {
          final matches = pattern.allMatches(lineText);
          for (final match in matches) {
            final amountStr = match.group(1);
            if (amountStr != null) {
              final amount = _parseAmount(amountStr);
              if (amount != null && amount > 0) {
                // Prefer amounts with context
                if (!foundWithContext || amount > (bestAmount ?? 0)) {
                  bestAmount = amount;
                  foundWithContext = true;
                }
              }
            }
          }
        }
      }
    }

    // If no amount found with context, try fallback patterns
    if (!foundWithContext) {
      double? maxFallbackAmount;
      for (final block in text.blocks) {
        for (final line in block.lines) {
          final lineText = line.text;
          for (final pattern in fallbackPatterns) {
            final matches = pattern.allMatches(lineText);
            for (final match in matches) {
              final amountStr = match.group(1);
              if (amountStr != null) {
                final amount = _parseAmount(amountStr);
                if (amount != null && amount > 0) {
                  // Ignore numbers that are too long (likely phone numbers/ids)
                  if (amountStr.replaceAll(RegExp(r'[,.]'), '').length <= 8) {
                    if (maxFallbackAmount == null ||
                        amount > maxFallbackAmount) {
                      maxFallbackAmount = amount;
                    }
                  }
                }
              }
            }
          }
        }
      }
      bestAmount = maxFallbackAmount;
    }

    return bestAmount;
  }

  static double? _parseAmount(String amountStr) {
    try {
      // Normalize: handle both comma and dot as thousand separators and decimal separators
      String normalized;
      if (amountStr.contains(',') && amountStr.contains('.')) {
        // If both are present: the last one is decimal
        final lastSeparator = amountStr.lastIndexOf(RegExp(r'[,.]'));
        final before = amountStr
            .substring(0, lastSeparator)
            .replaceAll(RegExp(r'[,.]'), '');
        final after = amountStr.substring(lastSeparator + 1);
        normalized = '$before.$after';
      } else if (amountStr.contains(',')) {
        // Only comma: check if it's thousand or decimal
        if (amountStr.split(',').last.length == 2) {
          // Comma is decimal (e.g., 123,45)
          normalized = amountStr.replaceAll(',', '.');
        } else {
          // Comma is thousand separator (e.g., 1,234)
          normalized = amountStr.replaceAll(',', '');
        }
      } else {
        // Only dot or no separators
        normalized = amountStr;
      }
      return double.tryParse(normalized);
    } catch (_) {
      return null;
    }
  }

  static String? _extractProvider(RecognizedText text) {
    final textLower = text.text.toLowerCase();

    if (textLower.contains('telebirr')) return 'Telebirr';
    if (textLower.contains('commercial bank') ||
        textLower.contains(' cbe ')) {
      return 'CBE';
    }

    return null;
  }

  static DateTime? _extractDateTime(RecognizedText text) {
    // Common date/time patterns
    final patterns = [
      RegExp(r'(\d{2})[\/\-](\d{2})[\/\-](\d{4})\s+(\d{1,2}):(\d{2})'),
      RegExp(r'(\d{4})[\/\-](\d{2})[\/\-](\d{2})\s+(\d{1,2}):(\d{2})'),
    ];

    for (final pattern in patterns) {
      final match = pattern.firstMatch(text.text);
      if (match != null) {
        try {
          // Try to parse, handle different orderings
          final groups = match.groups([1, 2, 3, 4, 5]);
          int? year, month, day, hour, minute;

          // Check if first group is 4-digit year
          if (groups[2] != null && groups[2]!.length == 4) {
            year = int.tryParse(groups[2]!);
            month = int.tryParse(groups[0]!);
            day = int.tryParse(groups[1]!);
          } else if (groups[0] != null && groups[0]!.length == 4) {
            year = int.tryParse(groups[0]!);
            month = int.tryParse(groups[1]!);
            day = int.tryParse(groups[2]!);
          } else {
            // Assume DD/MM/YYYY or MM/DD/YYYY - default to DD/MM/YYYY for ET
            day = int.tryParse(groups[0]!);
            month = int.tryParse(groups[1]!);
            year = int.tryParse(groups[2]!);
          }

          hour = int.tryParse(groups[3]!);
          minute = int.tryParse(groups[4]!);

          if (year != null &&
              month != null &&
              day != null &&
              hour != null &&
              minute != null) {
            return DateTime(year, month, day, hour, minute);
          }
        } catch (_) {}
      }
    }

    return null;
  }
}
