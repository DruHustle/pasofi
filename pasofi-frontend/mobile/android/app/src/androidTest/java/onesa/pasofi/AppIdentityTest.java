package onesa.pasofi;

import static org.junit.Assert.assertEquals;
import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AppIdentityTest {
    @Test public void applicationIdMatchesProject() {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("onesa.pasofi", app.getPackageName());
        assertEquals(app.getPackageName(), app.getString(R.string.package_name));
        assertEquals("PasoFi", app.getString(R.string.app_name));
        // Existing sign-in and payment callbacks keep their registered schemes.
        assertEquals("com.onesa.pasofi", app.getString(R.string.custom_url_scheme));
    }
}
