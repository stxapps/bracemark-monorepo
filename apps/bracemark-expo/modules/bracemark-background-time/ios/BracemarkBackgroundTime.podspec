require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

# Local pod, path-linked by expo autolinking into the APP target only: app.config.ts
# names it in the share extension's excludedExpoModules. `author` is required even here
# (bracemark-share's podspec says what leaving it out does).
Pod::Spec.new do |s|
  s.name           = 'BracemarkBackgroundTime'
  s.version        = package['version']
  s.summary        = 'Extra running time for a push when the Bracemark app leaves the screen'
  s.description    = package['description']
  s.author         = 'stxapps'
  s.homepage       = 'https://bracemark.com'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.9'
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule',
  }

  s.source_files = '**/*.{h,m,swift}'
end
