package in.vkshop.app;

import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {

    private boolean isExternalAppScheme(String url) {
        if (url == null) return false;
        String lower = url.toLowerCase();
        return lower.startsWith("upi://")
            || lower.startsWith("tez://")
            || lower.startsWith("phonepe://")
            || lower.startsWith("paytmmp://")
            || lower.startsWith("bhim://")
            || lower.startsWith("whatsapp://")
            || lower.startsWith("https://wa.me/")
            || lower.startsWith("https://api.whatsapp.com/")
            || lower.startsWith("tel:")
            || lower.startsWith("mailto:");
    }

    private boolean launchExternalUri(String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    String url = request != null && request.getUrl() != null ? request.getUrl().toString() : null;
                    if (isExternalAppScheme(url) && launchExternalUri(url)) {
                        return true;
                    }
                    return super.shouldOverrideUrlLoading(view, request);
                }

                @Override
                @SuppressWarnings("deprecation")
                public boolean shouldOverrideUrlLoading(WebView view, String url) {
                    if (isExternalAppScheme(url) && launchExternalUri(url)) {
                        return true;
                    }
                    return super.shouldOverrideUrlLoading(view, url);
                }
            });
        }
    }
}
