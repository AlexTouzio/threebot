package dev.threebot.mobile;

// Uses only the JDK so release builders can run this without Android or a network.
public class GatewayTest {
    public static void main(String[] args) {
        Gateway g = Gateway.parse(" Work.EXAMPLE.com:443/?bot=foo#fragment ", false);
        assert g.origin.equals("https://work.example.com");
        assert g.owns("https://work.example.com/jobs?sort=name");
        assert !g.owns("https://work.example.com:8443/");
        assert !g.owns("work.example.com");
        assert !g.owns("https://work.example.com.evil.example/");
        assert !g.owns("https://work.example.com@other.example/");
        for (String invalid : new String[]{null, "", "//gateway", "https://", "https://user@host", "https://host:0",
            "https://host:65536", "ftp://files", "file:///tmp", "https://one\\other", "http://127.0.0.1:8888",
            "https://two words", "https://user:pass@work.example.com", "https://host:"}) {
            assert Gateway.parse(invalid, false) == null : invalid;
        }
        assert Gateway.parse("localhost:9000", true).origin.equals("http://localhost:9000");
        assert Gateway.parse("http://[::1]:8000", true).origin.equals("http://[::1]:8000");
        assert Gateway.parse("https://localhost", true).origin.equals("https://localhost");
        assert Gateway.parse("http://127.0.0.1.example.org", true) == null;
        assert Gateway.parse("http://192.168.1.1", true) == null;
        assert g.chat("bot1").equals("https://work.example.com/?bot=bot1");
        assert g.chat("a&redirect=b").equals("https://work.example.com/");
        assert Gateway.botLink("threebot://open?bot=bot-a_2").equals("bot-a_2");
        assert Gateway.botLink("threebot://open?bot=x&server=https://other") == null;
        assert Gateway.botLink("threebot://open?bot=archived:a") == null;
        assert Gateway.botLink("threebot://other?bot=x") == null;
        assert g.appLink("threebot://open").equals("https://work.example.com/");
        assert g.appLink("threebot://open/?bot=scout").equals("https://work.example.com/?bot=scout");
        assert g.appLink("threebot://open?bot=../x") == null;
        assert g.appLink("https://work.example.com/") == null;
        assert g.display().equals("work.example.com");
        assert Gateway.parse("localhost:9000", true).display().equals("localhost:9000");
        assert "scout".equals(g.bot("https://work.example.com/?view=chat&bot=scout"));
        assert g.bot("https://work.example.com/?bot=archived:abc") == null;
        assert g.bot("https://other.example.com/?bot=scout") == null;
        assert g.bot("https://work.example.com/settings") == null;
        assert Gateway.isSignIn("https://team.cloudflareaccess.com/cdn-cgi/access/login");
        assert !Gateway.isSignIn("https://cloudflareaccess.com/");
        assert !Gateway.isSignIn("http://team.cloudflareaccess.com/");
        assert !Gateway.isSignIn("https://team.cloudflareaccess.com.evil.example/");
        assert !Gateway.isSignIn("not a url");
        System.out.println("Gateway origin, navigation and Bot link checks passed.");
    }
}
