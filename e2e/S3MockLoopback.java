import com.adobe.testing.s3mock.S3MockApplication;
import org.apache.catalina.connector.Connector;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.SpringApplication;

/** Keeps the executable S3Mock fallback's additional Tomcat connector on loopback. */
class S3MockLoopback {
    public static void main(String[] args) {
        var app = new SpringApplication(S3MockApplication.class);
        app.addInitializers(context -> context.getBeanFactory().addBeanPostProcessor(new BeanPostProcessor() {
            @Override
            public Object postProcessBeforeInitialization(Object bean, String name) {
                if (bean instanceof Connector connector && name.equals("httpConnector")) {
                    if (!connector.setProperty("address", "127.0.0.1")) {
                        throw new IllegalStateException("Unable to bind the storage connector to loopback");
                    }
                }
                return bean;
            }
        }));
        app.run(args);
    }
}
