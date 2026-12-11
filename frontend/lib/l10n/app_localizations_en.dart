// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for English (`en`).
class AppLocalizationsEn extends AppLocalizations {
  AppLocalizationsEn([String locale = 'en']) : super(locale);

  @override
  String get welcomeBack => 'Welcome Back!';

  @override
  String get signInContinue => 'Sign in to continue to your account';

  @override
  String get phoneNumber => 'Phone Number';

  @override
  String get password => 'Password';

  @override
  String get organizationId => 'Organization ID (Optional)';

  @override
  String get forgotPassword => 'Forgot Password?';

  @override
  String get signIn => 'Sign In';

  @override
  String get createAccount => 'Create Account';

  @override
  String get noAccount => 'Don\'t have an account? ';

  @override
  String get receivedInvitation => 'Received an invitation? ';

  @override
  String get activateInvitation => 'Activate Invitation';

  @override
  String get register => 'Register';

  @override
  String get createNewAccount => 'Create a new account';

  @override
  String get email => 'Email';

  @override
  String get verifyContinue => 'Verify & Continue';

  @override
  String get fullName => 'Full Name';

  @override
  String get businessName => 'Business Name';

  @override
  String get businessType => 'Business Type';

  @override
  String get city => 'City';

  @override
  String get confirmPassword => 'Confirm Password';

  @override
  String get verifyPhone => 'Verify Phone Number';

  @override
  String get next => 'Next';

  @override
  String get registerNow => 'Register Now';

  @override
  String get alreadyHaveAccount => 'Already have an account? ';

  @override
  String get loginNow => 'Login Now';

  @override
  String get error => 'Error';

  @override
  String get anErrorOccurred => 'An error occurred';

  @override
  String get retry => 'Retry';

  @override
  String get emailRequired => 'Email is required.';

  @override
  String get invalidEmail => 'Please enter a valid email address.';

  @override
  String get resetCodeSent =>
      'If the account exists, a reset code has been sent.';

  @override
  String get newResetCodeSent => 'New reset code sent!';

  @override
  String get otpRequired => 'Verification code is required.';

  @override
  String get otpSixDigits => 'Verification code must be 6 digits.';

  @override
  String get passwordRequired => 'Password is required.';

  @override
  String get passwordMinLength => 'Password must be at least 8 characters.';

  @override
  String get confirmPasswordRequired => 'Please confirm your password.';

  @override
  String get passwordsDoNotMatch => 'Passwords do not match.';

  @override
  String get passwordResetSuccess => 'Password reset successfully!';

  @override
  String get resendCode => 'Resend code';

  @override
  String resendCodeTimer(Object timer) {
    return 'Resend code ($timer)';
  }

  @override
  String get forgotPasswordTitle => 'Forgot Password';

  @override
  String get resetPasswordTitle => 'Reset Password';

  @override
  String get forgotPasswordSubtitle =>
      'Enter your email and we\'ll send you a verification code';

  @override
  String get resetPasswordSubtitle =>
      'Enter the verification code and your new password';

  @override
  String get verificationCodeLabel => 'Verification code';

  @override
  String get sendCodeButton => 'Send Code';

  @override
  String get resetPasswordButton => 'Reset Password';

  @override
  String get tryAgainButton => 'Try Again';
}
