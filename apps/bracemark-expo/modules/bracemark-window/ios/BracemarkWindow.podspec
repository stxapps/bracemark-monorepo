require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

# Local pod, path-linked from apps/bracemark-expo/modules by expo autolinking.
# `author` is required (a missing one fails `pod install` while prebuild still
# exits 0) and `license` is left off on purpose — both as BracemarkShare.podspec
# explains.
Pod::Spec.new do |s|
  s.name           = 'BracemarkWindow'
  s.version        = package['version']
  s.summary        = 'The safe area adapted to the iPadOS 26 window controls, for the bracemark-expo topbars'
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
