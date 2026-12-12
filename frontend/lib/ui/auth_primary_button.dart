import 'package:flutter/material.dart';
import '../theme/app_text.dart';
import '../theme/app_tokens.dart';

class AuthPrimaryButton extends StatelessWidget {
  const AuthPrimaryButton({
    super.key,
    required this.label,
    required this.loadingLabel,
    required this.isLoading,
    required this.onPressed,
    this.backgroundColor = AppTokens.obsidian950,
    this.foregroundColor = AppTokens.white,
  });

  final String label;
  final String loadingLabel;
  final bool isLoading;
  final VoidCallback? onPressed;
  final Color backgroundColor;
  final Color foregroundColor;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: AppTokens.buttonHeight,
      width: double.infinity,
      child: ElevatedButton(
        onPressed: isLoading ? null : onPressed,
        style: ElevatedButton.styleFrom(
          backgroundColor: backgroundColor,
          foregroundColor: foregroundColor,
          disabledBackgroundColor: backgroundColor,
          disabledForegroundColor: foregroundColor,
          overlayColor: foregroundColor.withValues(alpha: 0.08),
          elevation: AppTokens.cardElevation,
          shadowColor: AppTokens.transparent,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AppTokens.buttonRadius),
          ),
        ),
        child: isLoading
            ? Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  SizedBox(
                    width: AppTokens.progressSize,
                    height: AppTokens.progressSize,
                    child: CircularProgressIndicator(
                      strokeWidth: AppTokens.progressStroke,
                      valueColor: AlwaysStoppedAnimation(foregroundColor),
                    ),
                  ),
                  const SizedBox(width: AppTokens.dropdownIconGap),
                  Text(
                    loadingLabel,
                    style: AppText.authButton.copyWith(color: foregroundColor),
                  ),
                ],
              )
            : Text(
                label,
                style: AppText.authButton.copyWith(color: foregroundColor),
              ),
      ),
    );
  }
}
