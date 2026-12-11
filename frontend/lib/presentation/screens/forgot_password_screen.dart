import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/language_provider.dart';
import '../../core/utils/toast_service.dart';
import '../../l10n/app_localizations.dart';
import '../../theme/app_text.dart';
import '../../theme/app_tokens.dart';
import '../../ui/ui.dart';
import '../providers/auth_provider.dart';
import 'login_screen.dart';

class ForgotPasswordScreen extends ConsumerStatefulWidget {
  const ForgotPasswordScreen({super.key});

  @override
  ConsumerState<ForgotPasswordScreen> createState() =>
      _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends ConsumerState<ForgotPasswordScreen> {
  // State
  bool _obscurePassword = true;
  bool _obscureConfirmPassword = true;

  // Controllers
  final _emailController = TextEditingController();
  final _otpController = TextEditingController();
  final _passwordController = TextEditingController();
  final _confirmPasswordController = TextEditingController();

  // Focus Nodes
  final _emailFocusNode = FocusNode();
  final _otpFocusNode = FocusNode();
  final _passwordFocusNode = FocusNode();
  final _confirmPasswordFocusNode = FocusNode();

  // Focus States
  bool _emailFocused = false;
  bool _otpFocused = false;
  bool _passwordFocused = false;
  bool _confirmPasswordFocused = false;

  // Validation Errors
  String? _emailError;
  String? _otpError;
  String? _passwordError;
  String? _confirmPasswordError;

  bool _otpSent = false;
  bool _canResendOtp = false;
  int _resendTimer = 60;
  Timer? _resendTicker;

  @override
  void initState() {
    super.initState();
    _setupFocusListeners();
    _emailController.addListener(_clearError);
    _otpController.addListener(_clearError);
    _passwordController.addListener(_clearError);
    _confirmPasswordController.addListener(_clearError);
  }

  void _clearError() {
    ref.read(authNotifierProvider.notifier).clearError();
    setState(() {
      _emailError = null;
      _otpError = null;
      _passwordError = null;
      _confirmPasswordError = null;
    });
  }

  void _setupFocusListeners() {
    _emailFocusNode.addListener(() {
      setState(() => _emailFocused = _emailFocusNode.hasFocus);
    });
    _otpFocusNode.addListener(() {
      setState(() => _otpFocused = _otpFocusNode.hasFocus);
    });
    _passwordFocusNode.addListener(() {
      setState(() => _passwordFocused = _passwordFocusNode.hasFocus);
    });
    _confirmPasswordFocusNode.addListener(() {
      setState(
        () => _confirmPasswordFocused = _confirmPasswordFocusNode.hasFocus,
      );
    });
  }

  @override
  void dispose() {
    ref.read(authNotifierProvider.notifier).clearError();
    _resendTicker?.cancel();
    _emailController.removeListener(_clearError);
    _otpController.removeListener(_clearError);
    _passwordController.removeListener(_clearError);
    _confirmPasswordController.removeListener(_clearError);
    _emailController.dispose();
    _otpController.dispose();
    _passwordController.dispose();
    _confirmPasswordController.dispose();
    _emailFocusNode.dispose();
    _otpFocusNode.dispose();
    _passwordFocusNode.dispose();
    _confirmPasswordFocusNode.dispose();
    super.dispose();
  }

  void _startResendTimer() {
    _resendTicker?.cancel();
    _resendTicker = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) {
        timer.cancel();
        return;
      }
      setState(() => _resendTimer = _resendTimer - 1);
      if (_resendTimer <= 0) {
        timer.cancel();
        setState(() => _canResendOtp = true);
      }
    });
  }

  Future<void> _sendResetOtp() async {
    final l10n = AppLocalizations.of(context)!;
    final email = _emailController.text.trim().toLowerCase();
    if (email.isEmpty) {
      setState(() => _emailError = l10n.emailRequired);
      return;
    }
    if (!RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$').hasMatch(email)) {
      setState(() => _emailError = l10n.invalidEmail);
      return;
    }

    final notifier = ref.read(authNotifierProvider.notifier);
    await notifier.forgotPassword(email);
    final authState = ref.read(authNotifierProvider);
    if (authState.status != AuthStatus.error && mounted) {
      setState(() {
        _otpSent = true;
        _canResendOtp = false;
        _resendTimer = 60;
      });
      _startResendTimer();
      ToastService.showSuccess(l10n.resetCodeSent);
    }
  }

  Future<void> _resendOtp() async {
    final l10n = AppLocalizations.of(context)!;
    final email = _emailController.text.trim().toLowerCase();
    final notifier = ref.read(authNotifierProvider.notifier);
    await notifier.forgotPassword(email);
    final authState = ref.read(authNotifierProvider);
    if (authState.status != AuthStatus.error && mounted) {
      setState(() => _canResendOtp = false);
      _startResendTimer();
      ToastService.showSuccess(l10n.newResetCodeSent);
    }
  }

  Future<void> _submitReset() async {
    final l10n = AppLocalizations.of(context)!;
    final email = _emailController.text.trim().toLowerCase();

    final otp = _otpController.text.trim();
    if (otp.isEmpty) {
      setState(() => _otpError = l10n.otpRequired);
      return;
    }
    if (otp.length != 6) {
      setState(() => _otpError = l10n.otpSixDigits);
      return;
    }

    final password = _passwordController.text.trim();
    if (password.isEmpty) {
      setState(() => _passwordError = l10n.passwordRequired);
      return;
    }
    if (password.length < 8) {
      setState(() => _passwordError = l10n.passwordMinLength);
      return;
    }

    final confirmPassword = _confirmPasswordController.text.trim();
    if (confirmPassword.isEmpty) {
      setState(() => _confirmPasswordError = l10n.confirmPasswordRequired);
      return;
    }
    if (password != confirmPassword) {
      setState(() => _confirmPasswordError = l10n.passwordsDoNotMatch);
      return;
    }

    await ref
        .read(authNotifierProvider.notifier)
        .resetPassword(email, otp, password);

    final authState = ref.read(authNotifierProvider);
    if (authState.status != AuthStatus.error) {
      ToastService.showSuccess(l10n.passwordResetSuccess);
      if (mounted) {
        Navigator.pushReplacement(
          context,
          MaterialPageRoute(builder: (context) => const LoginScreen()),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final authState = ref.watch(authNotifierProvider);
    final topInset = MediaQuery.of(context).padding.top;
    final bottomInset = MediaQuery.of(context).padding.bottom;
    final headerHeight = AppTokens.headerVisibleHeight + topInset;

    return Scaffold(
      backgroundColor: AppTokens.ice50,
      body: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () => FocusScope.of(context).unfocus(),
        child: Stack(
          fit: StackFit.expand,
          children: [
            Positioned(
              top: 0,
              left: 0,
              right: 0,
              height: headerHeight + AppTokens.sheetTopRadius,
              child: _buildHeader(topInset),
            ),
            Positioned(
              top: headerHeight - AppTokens.sheetOverlap,
              left: 0,
              right: 0,
              bottom: 0,
              child: _buildSheet(authState, bottomInset),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildHeader(double topInset) {
    final logoTop = topInset + AppTokens.logoTopGap;
    final headerHeight =
        AppTokens.headerVisibleHeight + topInset + AppTokens.sheetTopRadius;

    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light.copyWith(
        statusBarColor: AppTokens.obsidian950,
        statusBarIconBrightness: Brightness.light,
        statusBarBrightness: Brightness.dark,
        systemNavigationBarColor: AppTokens.ice50,
      ),
      child: SizedBox(
        width: double.infinity,
        height: headerHeight,
        child: Stack(
          children: [
            Positioned.fill(
              child: RepaintBoundary(
                child: ExcludeSemantics(
                  child: CustomPaint(
                    painter: const AppHeaderPatternPainter(),
                    child: const SizedBox.expand(),
                  ),
                ),
              ),
            ),
            Positioned(
              top: topInset + AppTokens.authTopBarInset,
              left: AppTokens.authTopBarInset,
              child: AuthBackButton(
                onTap: () => Navigator.pop(context),
              ),
            ),
            Positioned(
              top: logoTop,
              left: 0,
              right: 0,
              child: Center(child: _buildLogo()),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildLogo() {
    return Semantics(
      label: 'App logo',
      child: SizedBox(
        width: AppTokens.logoTileSize + AppTokens.spaceXs,
        height: AppTokens.logoTileSize + AppTokens.spaceXs,
        child: const CustomPaint(painter: AppLogoPainter()),
      ),
    );
  }

  Widget _buildLanguageSwitcher() {
    final selected = ref.watch(languageProvider);
    return AuthLanguagePill(
      items: [
        for (final lang in AppLanguage.values)
          AuthLanguageItem(
            shortName: lang.shortName,
            label: 'Language ${lang.displayName}',
            selected: lang == selected,
            onTap: () => ref.read(languageProvider.notifier).select(lang),
          ),
      ],
    );
  }

  Widget _buildSheet(AuthState authState, double bottomInset) {
    final l10n = AppLocalizations.of(context)!;
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle.light.copyWith(
        systemNavigationBarColor: AppTokens.ice50,
        systemNavigationBarDividerColor: AppTokens.ice50,
        systemNavigationBarIconBrightness: Brightness.dark,
      ),
      child: Container(
        clipBehavior: Clip.antiAlias,
        decoration: BoxDecoration(
          color: AppTokens.ice50,
          borderRadius: BorderRadius.only(
            topLeft: Radius.circular(AppTokens.sheetTopRadius),
          ),
        ),
        child: Stack(
          children: [
            Positioned.fill(
              child: CustomScrollView(
                keyboardDismissBehavior:
                    ScrollViewKeyboardDismissBehavior.onDrag,
                slivers: [
                  SliverFillRemaining(
                    child: LayoutBuilder(
                      builder: (context, constraints) {
                        return SingleChildScrollView(
                          physics: const ClampingScrollPhysics(),
                          child: ConstrainedBox(
                            constraints: BoxConstraints(
                              minHeight: constraints.maxHeight,
                            ),
                            child: Align(
                              alignment: Alignment.topCenter,
                              child: ConstrainedBox(
                                constraints: const BoxConstraints(
                                  maxWidth: AppTokens.formMaxWidth,
                                ),
                                child: Padding(
                                  padding: EdgeInsets.fromLTRB(
                                    AppTokens.sheetHorizontalPadding,
                                    AppTokens.sheetTopPadding,
                                    AppTokens.sheetHorizontalPadding,
                                    AppTokens.sheetBottomPadding + bottomInset,
                                  ),
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.stretch,
                                    children: [
                                      const SizedBox(
                                        height:
                                            AppTokens.languageTopPadding +
                                            AppTokens.languageItemHeight +
                                            AppTokens.languagePillPadding * 2 +
                                            AppTokens.titleLanguageGap,
                                      ),
                                      _buildTitle(),
                                      const SizedBox(
                                        height: AppTokens.fieldGap,
                                      ),
                                      _buildEmailField(),
                                      if (_otpSent) ...[
                                        const SizedBox(
                                          height: AppTokens.fieldGap,
                                        ),
                                        _buildOtpField(),
                                        const SizedBox(
                                          height: AppTokens.fieldErrorGap,
                                        ),
                                        Align(
                                          alignment: Alignment.centerRight,
                                          child: AuthTextLink(
                                            label: _canResendOtp
                                                ? l10n.resendCode
                                                : l10n.resendCodeTimer(
                                                    _resendTimer.toString()),
                                            onPressed: _resendOtp,
                                            enabled: _canResendOtp,
                                          ),
                                        ),
                                        const SizedBox(
                                          height: AppTokens.fieldGap,
                                        ),
                                        _buildPasswordField(),
                                        const SizedBox(
                                          height: AppTokens.fieldGap,
                                        ),
                                        _buildConfirmPasswordField(),
                                      ],
                                      if (authState.status ==
                                          AuthStatus.error) ...[
                                        const SizedBox(
                                          height: AppTokens.fieldGap,
                                        ),
                                        _buildErrorBox(authState),
                                      ],
                                      const SizedBox(
                                        height: AppTokens.buttonGap,
                                      ),
                                      _buildPrimaryButton(authState, l10n),
                                      const SizedBox(
                                        height: AppTokens.bottomGap,
                                      ),
                                      _buildLoginLink(l10n),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                        );
                      },
                    ),
                  ),
                ],
              ),
            ),
            Positioned(
              top: AppTokens.languageTopPadding,
              right: AppTokens.languageRightPadding,
              child: _buildLanguageSwitcher(),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildTitle() {
    final l10n = AppLocalizations.of(context)!;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          _otpSent ? l10n.resetPasswordTitle : l10n.forgotPasswordTitle,
          textAlign: TextAlign.center,
          style: AppText.authTitle,
        ),
        const SizedBox(height: AppTokens.spaceXs),
        Text(
          _otpSent
              ? l10n.resetPasswordSubtitle
              : l10n.forgotPasswordSubtitle,
          textAlign: TextAlign.center,
          style: AppText.authSubtitle,
        ),
      ],
    );
  }

  Widget _buildOtpField() {
    final l10n = AppLocalizations.of(context)!;
    return AuthTextField(
      controller: _otpController,
      focusNode: _otpFocusNode,
      focused: _otpFocused,
      label: l10n.verificationCodeLabel,
      hint: '123456',
      error: _otpError,
      keyboardType: TextInputType.number,
      maxLength: 6,
    );
  }

  Widget _buildEmailField() {
    final l10n = AppLocalizations.of(context)!;
    return AuthTextField(
      controller: _emailController,
      focusNode: _emailFocusNode,
      focused: _emailFocused,
      label: l10n.email,
      hint: 'you@example.com',
      error: _emailError,
      keyboardType: TextInputType.emailAddress,
      autofill: AutofillHints.email,
    );
  }

  Widget _buildPasswordField() {
    final l10n = AppLocalizations.of(context)!;
    return AuthTextField(
      controller: _passwordController,
      focusNode: _passwordFocusNode,
      focused: _passwordFocused,
      label: l10n.password,
      hint: '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022',
      error: _passwordError,
      obscure: _obscurePassword,
      autofill: AutofillHints.password,
      suffix: PasswordVisibilityButton(
        obscure: _obscurePassword,
        onTap: () => setState(() => _obscurePassword = !_obscurePassword),
      ),
    );
  }

  Widget _buildConfirmPasswordField() {
    final l10n = AppLocalizations.of(context)!;
    return AuthTextField(
      controller: _confirmPasswordController,
      focusNode: _confirmPasswordFocusNode,
      focused: _confirmPasswordFocused,
      label: l10n.confirmPassword,
      hint: '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022',
      error: _confirmPasswordError,
      obscure: _obscureConfirmPassword,
      autofill: AutofillHints.password,
      suffix: PasswordVisibilityButton(
        obscure: _obscureConfirmPassword,
        onTap: () =>
            setState(() => _obscureConfirmPassword = !_obscureConfirmPassword),
      ),
    );
  }

  Widget _buildPrimaryButton(AuthState authState, AppLocalizations l10n) {
    if (authState.status == AuthStatus.loading) {
      return const Center(child: SvLoader.page());
    }

    if (authState.status == AuthStatus.error) {
      return _buildErrorState(authState, l10n);
    }

    final text = _otpSent ? l10n.resetPasswordButton : l10n.sendCodeButton;
    return AuthPrimaryButton(
      label: text,
      loadingLabel: text,
      isLoading: false,
      onPressed: _otpSent ? _submitReset : _sendResetOtp,
    );
  }

  Widget _buildErrorState(AuthState authState, AppLocalizations l10n) {
    void clearError() {
      ref.read(authNotifierProvider.notifier).clearError();
    }

    return Column(
      children: [
        AuthErrorBanner(
          title: l10n.error,
          message:
              authState.errorMessage ?? l10n.anErrorOccurred,
          retryLabel: l10n.retry,
          onRetry: clearError,
        ),
        const SizedBox(height: AppTokens.fieldGap),
        AuthPrimaryButton(
          label: l10n.tryAgainButton,
          loadingLabel: l10n.tryAgainButton,
          isLoading: false,
          onPressed: clearError,
        ),
      ],
    );
  }

  Widget _buildErrorBox(AuthState authState) {
    final l10n = AppLocalizations.of(context)!;
    return AuthErrorBanner(
      message:
          authState.errorMessage ?? l10n.anErrorOccurred,
    );
  }

  Widget _buildLoginLink(AppLocalizations l10n) {
    return AuthBottomLine(
      prompt: l10n.alreadyHaveAccount,
      action: l10n.loginNow,
      onTap: () {
        Navigator.pushReplacement(
          context,
          MaterialPageRoute(builder: (context) => const LoginScreen()),
        );
      },
    );
  }
}