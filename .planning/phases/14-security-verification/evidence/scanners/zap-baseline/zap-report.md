# ZAP Scanning Report

ZAP by [Checkmarx](https://checkmarx.com/).


## Summary of Alerts

| Risk Level | Number of Alerts |
| --- | --- |
| High | 0 |
| Medium | 2 |
| Low | 1 |
| Informational | 2 |




## Insights

| Level | Reason | Site | Description | Statistic |
| --- | --- | --- | --- | --- |
| Low | Warning |  | ZAP warnings logged - see the zap.log file for details | 1    |
| Info | Informational | http://127.0.0.1:3100 | Percentage of responses with status code 2xx | 93 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of responses with status code 3xx | 6 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with content type application/javascript | 57 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with content type application/manifest+json | 2 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with content type font/woff2 | 4 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with content type image/png | 2 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with content type image/svg+xml | 2 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with content type text/css | 4 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with content type text/html | 21 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with method GET | 90 % |
| Info | Informational | http://127.0.0.1:3100 | Percentage of endpoints with method POST | 9 % |
| Info | Informational | http://127.0.0.1:3100 | Count of total endpoints | 42    |







## Alerts

| Name | Risk Level | Number of Instances |
| --- | --- | --- |
| Absence of Anti-CSRF Tokens | Medium | Systemic |
| CSP: style-src unsafe-inline | Medium | Systemic |
| CSP: Notices | Low | Systemic |
| Authentication Request Identified | Informational | 2 |
| Content-Type Header Missing | Informational | 1 |




## Alert Detail



### [ Absence of Anti-CSRF Tokens ](https://www.zaproxy.org/docs/alerts/10202/)



##### Medium (Low)

### Description

No Anti-CSRF tokens were found in a HTML submission form.
A cross-site request forgery is an attack that involves forcing a victim to send an HTTP request to a target destination without their knowledge or intent in order to perform an action as the victim. The underlying cause is application functionality using predictable URL/form actions in a repeatable way. The nature of the attack is that CSRF exploits the trust that a web site has for a user. By contrast, cross-site scripting (XSS) exploits the trust that a user has for a web site. Like XSS, CSRF attacks are not necessarily cross-site, but they can be. Cross-site request forgery is also known as CSRF, XSRF, one-click attack, session riding, confused deputy, and sea surf.

CSRF attacks are effective in a number of situations, including:
    * The victim has an active session on the target site.
    * The victim is authenticated via HTTP auth on the target site.
    * The victim is on the same local network as the target site.

CSRF has primarily been used to perform an action against a target site using the victim's privileges, but recent techniques have been discovered to disclose information by gaining access to the response. The risk of information disclosure is dramatically increased when the target site is vulnerable to XSS, because XSS can be used as a platform for CSRF, allowing the attack to operate within the bounds of the same-origin policy.

* URL: http://127.0.0.1:3100/
  * Node Name: `http://127.0.0.1:3100/`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form class="space-y-4" noValidate="" aria-describedby="login-error" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" "password" ].`
* URL: http://127.0.0.1:3100/forgot-password
  * Node Name: `http://127.0.0.1:3100/forgot-password`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form class="space-y-4" noValidate="" aria-describedby="reset-error" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" ].`
* URL: http://127.0.0.1:3100/login%3Fnext=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:3100/login (next)`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form class="space-y-4" noValidate="" aria-describedby="login-error" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" "password" ].`
* URL: http://127.0.0.1:3100/signup
  * Node Name: `http://127.0.0.1:3100/signup`
  * Method: `GET`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form class="space-y-4" noValidate="" aria-describedby="signup-error" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "accept-terms" "confirm-password" "email" "full-name" "password" ].`
* URL: http://127.0.0.1:3100/login%3Fnext=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:3100/login (next)(email,password)`
  * Method: `POST`
  * Parameter: ``
  * Attack: ``
  * Evidence: `<form class="space-y-4" noValidate="" aria-describedby="login-error" method="post">`
  * Other Info: `No known Anti-CSRF token [anticsrf, CSRFToken, __RequestVerificationToken, csrfmiddlewaretoken, authenticity_token, OWASP_CSRFTOKEN, anoncsrf, csrf_token, _csrf, _csrfSecret, __csrf_magic, CSRF, _token, _csrf_token, _csrfToken] was found in the following HTML form: [Form 1: "email" "password" ].`

Instances: Systemic


### Solution

Phase: Architecture and Design
Use a vetted library or framework that does not allow this weakness to occur or provides constructs that make this weakness easier to avoid.
For example, use anti-CSRF packages such as the OWASP CSRFGuard.

Phase: Implementation
Ensure that your application is free of cross-site scripting issues, because most CSRF defenses can be bypassed using attacker-controlled script.

Phase: Architecture and Design
Generate a unique nonce for each form, place the nonce into the form, and verify the nonce upon receipt of the form. Be sure that the nonce is not predictable (CWE-330).
Note that this can be bypassed using XSS.

Identify especially dangerous operations. When the user performs a dangerous operation, send a separate confirmation request to ensure that the user intended to perform that operation.
Note that this can be bypassed using XSS.

Use the ESAPI Session Management control.
This control includes a component for CSRF.

Do not use the GET method for any request that triggers a state change.

Phase: Implementation
Check the HTTP Referer header to see if the request originated from an expected page. This could break legitimate functionality, because users or proxies may have disabled sending the Referer for privacy reasons.

### Reference


* [ https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html ](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
* [ https://cwe.mitre.org/data/definitions/352.html ](https://cwe.mitre.org/data/definitions/352.html)


#### CWE Id: [ 352 ](https://cwe.mitre.org/data/definitions/352.html)


#### WASC Id: 9

#### Source ID: 3

### [ CSP: style-src unsafe-inline ](https://www.zaproxy.org/docs/alerts/10055/)



##### Medium (High)

### Description

Content Security Policy (CSP) is an added layer of security that helps to detect and mitigate certain types of attacks. Including (but not limited to) Cross Site Scripting (XSS), and data injection attacks. These attacks are used for everything from data theft to site defacement or distribution of malware. CSP provides a set of standard HTTP headers that allow website owners to declare approved sources of content that browsers should be allowed to load on that page — covered types are JavaScript, CSS, HTML frames, fonts, images and embeddable objects such as Java applets, ActiveX, audio and video files.

* URL: http://127.0.0.1:3100/
  * Node Name: `http://127.0.0.1:3100/`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-P3g9Zil0Ju6PBKuh3KE5JQ==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:3100/forgot-password
  * Node Name: `http://127.0.0.1:3100/forgot-password`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-gJFoBsxoBCNK0W5L9HLXrg==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:3100/login%3Fnext=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:3100/login (next)`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-1wRO+ZgeQAt9MRUBW5L7AQ==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:3100/login%3Fnext=%252Frobots.txt
  * Node Name: `http://127.0.0.1:3100/login (next)`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-H8ilo/j6NniSjyBkswlrJA==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `style-src includes unsafe-inline.`
* URL: http://127.0.0.1:3100/login%3Fnext=%252F
  * Node Name: `http://127.0.0.1:3100/login (next)`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-g1hTJ/2doo1sY+LybR+K8g==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `style-src includes unsafe-inline.`

Instances: Systemic


### Solution

Ensure that your web server, application server, load balancer, etc. is properly configured to set the Content-Security-Policy header.

### Reference


* [ https://www.w3.org/TR/CSP/ ](https://www.w3.org/TR/CSP/)
* [ https://caniuse.com/#search=content+security+policy ](https://caniuse.com/#search=content+security+policy)
* [ https://content-security-policy.com/ ](https://content-security-policy.com/)
* [ https://github.com/HtmlUnit/htmlunit-csp ](https://github.com/HtmlUnit/htmlunit-csp)
* [ https://web.dev/articles/csp#resource-options ](https://web.dev/articles/csp#resource-options)


#### CWE Id: [ 693 ](https://cwe.mitre.org/data/definitions/693.html)


#### WASC Id: 15

#### Source ID: 3

### [ CSP: Notices ](https://www.zaproxy.org/docs/alerts/10055/)



##### Low (High)

### Description

Content Security Policy (CSP) is an added layer of security that helps to detect and mitigate certain types of attacks. Including (but not limited to) Cross Site Scripting (XSS), and data injection attacks. These attacks are used for everything from data theft to site defacement or distribution of malware. CSP provides a set of standard HTTP headers that allow website owners to declare approved sources of content that browsers should be allowed to load on that page — covered types are JavaScript, CSS, HTML frames, fonts, images and embeddable objects such as Java applets, ActiveX, audio and video files.

* URL: http://127.0.0.1:3100/
  * Node Name: `http://127.0.0.1:3100/`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-P3g9Zil0Ju6PBKuh3KE5JQ==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `Warnings:
The report-uri directive has been deprecated in favor of the new report-to directive
`
* URL: http://127.0.0.1:3100/forgot-password
  * Node Name: `http://127.0.0.1:3100/forgot-password`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-gJFoBsxoBCNK0W5L9HLXrg==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `Warnings:
The report-uri directive has been deprecated in favor of the new report-to directive
`
* URL: http://127.0.0.1:3100/login%3Fnext=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:3100/login (next)`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-1wRO+ZgeQAt9MRUBW5L7AQ==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `Warnings:
The report-uri directive has been deprecated in favor of the new report-to directive
`
* URL: http://127.0.0.1:3100/login%3Fnext=%252Frobots.txt
  * Node Name: `http://127.0.0.1:3100/login (next)`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-H8ilo/j6NniSjyBkswlrJA==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `Warnings:
The report-uri directive has been deprecated in favor of the new report-to directive
`
* URL: http://127.0.0.1:3100/login%3Fnext=%252F
  * Node Name: `http://127.0.0.1:3100/login (next)`
  * Method: `GET`
  * Parameter: `content-security-policy`
  * Attack: ``
  * Evidence: `default-src 'self'; script-src 'self' 'nonce-g1hTJ/2doo1sY+LybR+K8g==' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:54321; font-src 'self' data:; connect-src 'self' http://127.0.0.1:54321 ws://127.0.0.1:54321; frame-src 'self' blob: http://127.0.0.1:54321 https://challenges.cloudflare.com; worker-src 'self'; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; report-uri /api/csp-report; report-to csp`
  * Other Info: `Warnings:
The report-uri directive has been deprecated in favor of the new report-to directive
`

Instances: Systemic


### Solution

Ensure that your web server, application server, load balancer, etc. is properly configured to set the Content-Security-Policy header.

### Reference


* [ https://www.w3.org/TR/CSP/ ](https://www.w3.org/TR/CSP/)
* [ https://caniuse.com/#search=content+security+policy ](https://caniuse.com/#search=content+security+policy)
* [ https://content-security-policy.com/ ](https://content-security-policy.com/)
* [ https://github.com/HtmlUnit/htmlunit-csp ](https://github.com/HtmlUnit/htmlunit-csp)
* [ https://web.dev/articles/csp#resource-options ](https://web.dev/articles/csp#resource-options)


#### CWE Id: [ 693 ](https://cwe.mitre.org/data/definitions/693.html)


#### WASC Id: 15

#### Source ID: 3

### [ Authentication Request Identified ](https://www.zaproxy.org/docs/alerts/10111/)



##### Informational (High)

### Description

The given request has been identified as an authentication request. The 'Other Info' field contains a set of key=value lines which identify any relevant fields. If the request is in a context which has an Authentication Method set to "Auto-Detect" then this rule will change the authentication to match the request identified.

* URL: http://127.0.0.1:3100/login
  * Node Name: `http://127.0.0.1:3100/login ()(email,password)`
  * Method: `POST`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:3100/login`
* URL: http://127.0.0.1:3100/login%3Fnext=%252Fsitemap.xml
  * Node Name: `http://127.0.0.1:3100/login (next)(email,password)`
  * Method: `POST`
  * Parameter: `email`
  * Attack: ``
  * Evidence: `password`
  * Other Info: `userParam=email
userValue=zaproxy@example.com
passwordParam=password
referer=http://127.0.0.1:3100/login?next=%2Fsitemap.xml`


Instances: 2

### Solution

This is an informational alert rather than a vulnerability and so there is nothing to fix.

### Reference


* [ https://www.zaproxy.org/docs/desktop/addons/authentication-helper/auth-req-id/ ](https://www.zaproxy.org/docs/desktop/addons/authentication-helper/auth-req-id/)



#### Source ID: 3

### [ Content-Type Header Missing ](https://www.zaproxy.org/docs/alerts/10019/)



##### Informational (Medium)

### Description

The Content-Type header was either missing or empty.

* URL: http://127.0.0.1:3100/
  * Node Name: `http://127.0.0.1:3100/`
  * Method: `GET`
  * Parameter: `content-type`
  * Attack: ``
  * Evidence: ``
  * Other Info: ``


Instances: 1

### Solution

Ensure each page is setting the specific and appropriate content-type value for the content being delivered.

### Reference


* [ https://learn.microsoft.com/en-us/previous-versions/windows/internet-explorer/ie-developer/compatibility/gg622941(v=vs.85) ](https://learn.microsoft.com/en-us/previous-versions/windows/internet-explorer/ie-developer/compatibility/gg622941(v=vs.85))


#### CWE Id: [ 345 ](https://cwe.mitre.org/data/definitions/345.html)


#### WASC Id: 12

#### Source ID: 3


